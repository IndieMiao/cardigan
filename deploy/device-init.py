#!/usr/bin/env python3
"""Cardigan one-time device initialisation (C-706).

The Workbench generates this script for one confirmed add-worker wizard and
the person at the new device runs it once with sudo (normally `pair-device.py`
pipes it to `sudo python3 -IB -`, so it is never written to disk). It does
only the following, in this order:

  1. create the dedicated group and account (fixed UID/GID, no password,
     shell /bin/sh, no other groups);
  2. create its HOME, the project work root and the fixed private
     directories, with the ADR 0012 owners and modes;
  3. install the control host's SSH public key as `authorized_keys` with the
     `restrict` option;
  4. write the ADR 0012 claim markers and the installer binding, then run the
     bundled install-*-worker.py `--check` and `--apply` (private layout,
     lock files and worker-primitives.py);
  5. only if the new account's `sudo -n -l` asks for a password, add the
     per-account drop-in `Defaults:<account> listpw=never` (checked with
     `visudo -cf`; it grants nothing).

Every conflict is checked before the first change: an existing account,
group, id, directory or file stops it with nothing changed. It installs no
other software, never edits /etc/sudoers itself, holds no credentials and
deletes itself and its temporary copy of the installer when it ends.

C-1059: `cardigan worker add` on a machine that already serves another
project generates a version 2 plan. It does the same, and then also:

  6. install worker-files.py, worker-git.py and the two agent tools from the
     control host's release embedded here (never the copy on the device), and
     replace a stale worker-primitives.py the same way;
  7. on Linux, give the account's user slice the CPU, memory and task limits
     of the first sibling worker account that has all three (the documented
     defaults when none has);
  8. link the sibling's root-held ~/.local/bin tools (hc, node, pnpm, ...)
     into the new account's root-held ~/.local/bin;
  9. on macOS, wait for the control host's first SSH login, which makes the
     system hand HOME to the account, and give it back to root.

A version 2 plan may be run again: when the account, its markers and its
installer binding already exist exactly as planned it skips the creation and
only repeats steps 4-8, putting a drifted HOME, ~/.ssh, ~/.local or
~/.local/bin (owned by the account itself) back to root. Anything that is
not exactly the planned account still stops it with nothing changed.
"""
import base64
import grp
import json
import os
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time

# Replaced by the Workbench with base64 JSON literals only.
PLAN = None  # @plan
FILES = None  # @files

# C-839: the work root and HOME need room to work in; the config and sudoers
# directories only take a few KB, and SteamOS keeps `/` read-only with under
# 1 GiB free, so nothing is required of a partition this script does not use.
MIN_FREE = 1 << 30
CONFIG_FREE = 16 << 20
TIMEOUT_MS = 15000
PROJECT = re.compile(r'[A-Za-z0-9_][A-Za-z0-9._-]{0,63}')
ACCOUNT = re.compile(r'cg_[a-z0-9_]{1,26}')
KEY = re.compile(r'restrict ssh-ed25519 ([A-Za-z0-9+/]{68})')
KEY_BLOB = b'\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20'
CONFIG_DIR = {'linux': '/etc/cardigan', 'darwin': '/Library/Cardigan'}
SUDOERS_DIR = {'linux': '/etc/sudoers.d', 'darwin': '/private/etc/sudoers.d'}
WORK_PARENTS = {'linux': ('/srv/cardigan-workers', '/home/cardigan-workers'),
                'darwin': ('/Users/cardigan-workers',)}
HOME_PARENT = {'linux': '/home', 'darwin': '/Users'}
INSTALLERS = ('install-macos-worker.py', 'install-linux-worker.py', 'worker-primitives.py')
# C-1059: version 2 also carries the helpers and agent tools of the control host's release.
HELPERS = ('worker-files.py', 'worker-git.py')
AGENT_TOOLS = ('agent-tools/download-attachment.mjs', 'agent-tools/upload-evidence.mjs')
RELEASE = INSTALLERS + HELPERS + AGENT_TOOLS
# docs/linux-worker.md section 4: used only when no sibling account has limits.
DEFAULT_LIMITS = {'cpu_percent': 100, 'memory_bytes': 4 << 30, 'tasks': 256}
LIMITS_DIR = '/etc/systemd/system'
WAIT_LOGIN_SECONDS = 900
WAIT_POLL_SECONDS = 2
TOOL_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._+-]{0,63}')
SAFE_ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'}
DENIED = ('may not run sudo', 'is not allowed to run sudo', 'is not in the sudoers file')

# Test seam only; always empty when run for real.
PREFIX = ''


class Invalid(Exception):
    """The generated plan is not one this script accepts."""


class Failed(Exception):
    """A change did not complete."""


def at(path):
    return PREFIX + path


V1_KEYS = {'version', 'os', 'project', 'account', 'uid', 'gid', 'home', 'work', 'public_key'}
V2_KEYS = V1_KEYS | {'siblings', 'listen_port'}


def load(plan, files):
    """Validate the embedded plan; the fixed scope cannot be widened by it."""
    if not isinstance(plan, dict) or plan.get('version') not in (1, 2) or set(plan) != (
            V1_KEYS if plan['version'] == 1 else V2_KEYS):
        raise Invalid('plan')
    system, project, account = plan['os'], plan['project'], plan['account']
    if system not in CONFIG_DIR:
        raise Invalid('os')
    if not isinstance(project, str) or not PROJECT.fullmatch(project):
        raise Invalid('project')
    if not isinstance(account, str) or not ACCOUNT.fullmatch(account):
        raise Invalid('account')
    for key in ('uid', 'gid'):
        value = plan[key]
        if type(value) is not int or not 501 <= value <= 2147483647:
            raise Invalid(key)
    if plan['home'] != HOME_PARENT[system] + '/' + account:
        raise Invalid('home')
    if plan['work'] not in [parent + '/' + project for parent in WORK_PARENTS[system]]:
        raise Invalid('work')
    match = KEY.fullmatch(plan['public_key']) if isinstance(plan['public_key'], str) else None
    if not match or not base64.b64decode(match.group(1)).startswith(KEY_BLOB):
        raise Invalid('public_key')
    if plan['version'] == 2:
        siblings = plan['siblings']
        if (not isinstance(siblings, list) or len(siblings) > 16 or len(set(siblings)) != len(siblings)
                or not all(isinstance(n, str) and ACCOUNT.fullmatch(n) and n != account for n in siblings)):
            raise Invalid('siblings')
        port = plan['listen_port']
        if port is not None and (type(port) is not int or not 1024 <= port <= 65535):
            raise Invalid('listen_port')
    names = INSTALLERS if plan['version'] == 1 else RELEASE
    if not isinstance(files, dict) or set(files) != set(names):
        raise Invalid('files')
    return plan, {name: base64.b64decode(files[name], validate=True) for name in names}


def key_line(plan):
    """The authorized_keys line; a tunnelled binding may listen on its one loopback port."""
    port = plan.get('listen_port')
    if port is None:
        return plan['public_key']
    return 'restrict,port-forwarding,permitlisten="127.0.0.1:%d" %s' % (port, plan['public_key'][len('restrict '):])


def paths(plan):
    system, account, home, work = plan['os'], plan['account'], plan['home'], plan['work']
    return {
        'config': CONFIG_DIR[system],
        'binding': '%s/worker-%s.json' % (CONFIG_DIR[system], plan['project']),
        'sudoers': '%s/cardigan-worker-%s' % (SUDOERS_DIR[system], account),
        'parent': os.path.dirname(work),
        'keys': home + '/.ssh/authorized_keys',
        'project_marker': home + '/.cardigan-project',
        'worker_marker': work + '/.cardigan-worker',
    }


def actions(plan):
    a, p = plan['account'], paths(plan)
    installer = 'install-%s-worker.py' % ('macos' if plan['os'] == 'darwin' else 'linux')
    return [
        '创建组 %s（GID %d）和账号 %s（UID %d），无密码、shell /bin/sh、不加入其它组' % (a, plan['gid'], a, plan['uid']),
        '创建 %s（root:%s 0750），其中 .ssh、.local、.local/bin 为 root:%s 0750，'
        '.config、.cache、.local/state、.local/share 为 %s 0700' % (plan['home'], a, a, a),
        '创建工作根 %s（root:%s 0750）；%s 不存在时创建为 root 0755' % (plan['work'], a, p['parent']),
        '写入 %s（root:%s 0640）：控制主机的 SSH 公钥，带 restrict' % (p['keys'], a),
        '写入认领标记 %s、%s 和安装配置 %s（root 持有）' % (p['project_marker'], p['worker_marker'], p['binding']),
        '用随附的 %s 先 --check 再 --apply：创建私有目录、锁文件和 worker-primitives.py' % installer,
        '仅当 %s 执行 sudo -n -l 被要求输入密码时，写入 %s，内容只有 Defaults:%s listpw=never（visudo 校验，不授予任何命令）'
        % (a, p['sudoers'], a),
        '结束后删除本脚本和临时文件；不安装其它软件，不修改 /etc/sudoers',
    ] if plan['version'] == 1 else [
        '账号 %s 不存在时：创建组 %s（GID %d）和账号（UID %d），HOME %s、工作根 %s、authorized_keys、认领标记和安装配置，同首次初始化；'
        '已存在且与计划完全一致时跳过创建，否则停下不改动' % (a, a, plan['gid'], plan['uid'], plan['home'], plan['work']),
        'HOME、.ssh、.local、.local/bin 被系统改成 %s 持有时改回 root:%s 0750' % (a, a),
        '用随附的 %s 先 --check 再 --apply；worker-primitives.py 与本脚本随附的版本不同时先替换' % installer,
        '按控制主机当前发行版安装 %s/libexec 下的 worker-files.py、worker-git.py 和 agent-tools（root:%s 0750）'
        % (plan['work'], a),
        ('按同机账号 %s 的 user slice 设置 CPU、内存、任务数上限（都没有时用 CPUQuota=100%%、MemoryMax=4G、TasksMax=256；'
         '它的 TasksMax 没有配置过时任务数用 TasksMax=256）'
         % '、'.join(plan['siblings']) if plan['siblings'] else
         '设置 user slice 上限 CPUQuota=100%、MemoryMax=4G、TasksMax=256') if plan['os'] == 'linux'
        else 'macOS 没有 cgroup，资源上限由控制主机的机器名额管理',
        ('把同机账号 %s 的 ~/.local/bin 里 root 持有的工具链接到 %s/.local/bin' % (plan['siblings'][0], plan['home'])
         if plan['siblings'] else '没有同机账号，不链接工具'),
        '仅当 %s 执行 sudo -n -l 被要求输入密码时，写入 %s，内容只有 Defaults:%s listpw=never（visudo 校验，不授予任何命令）'
        % (a, p['sudoers'], a),
        ('新建账号时等待控制主机第一次 SSH 登录（最多 %d 分钟），把系统交给 %s 的 HOME 改回 root' % (WAIT_LOGIN_SECONDS // 60, a)
         if plan['os'] == 'darwin' else '不等待登录'),
        '结束后删除本脚本和临时文件；不修改 /etc/sudoers',
    ]


# Operations below are module functions so tests can observe them.

def is_root():
    return os.geteuid() == 0


def current_os():
    return 'darwin' if sys.platform == 'darwin' else 'linux' if sys.platform.startswith('linux') else None


def run(argv):
    result = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            env=SAFE_ENV, timeout=120)
    if result.returncode != 0:
        raise Failed('%s 退出码 %d' % (os.path.basename(argv[0]), result.returncode))
    return result.stdout.decode('utf-8', 'replace')


def chown(fd, uid, gid):
    os.fchown(fd, uid, gid)


def tool(name):
    return shutil.which(name, path=SAFE_ENV['PATH'])


def user_taken(name=None, uid=None):
    try:
        pwd.getpwnam(name) if name is not None else pwd.getpwuid(uid)
        return True
    except KeyError:
        return False


def group_taken(name=None, gid=None):
    try:
        grp.getgrnam(name) if name is not None else grp.getgrgid(gid)
        return True
    except KeyError:
        return False


def directory_records(kind, attribute):
    """`dscl . -list` of local records; complements the system lookups on macOS."""
    out = run(['/usr/bin/dscl', '.', '-list', kind, attribute])
    return [line.split() for line in out.splitlines() if line.strip()]


def sudo_listing(account):
    """What the new account sees for `sudo -n -l`, as the wizard asks it over SSH."""
    result = subprocess.run(['/usr/bin/sudo', '-n', '-u', account, '--', '/usr/bin/env', 'LC_ALL=C',
                             '/usr/bin/sudo', '-n', '-l'],
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            env=SAFE_ENV, timeout=60, cwd='/')
    text = result.stdout.decode('utf-8', 'replace')
    if result.returncode != 0 and any(mark in text for mark in DENIED):
        return 'denied'
    if result.returncode != 0 and 'a password is required' in text:
        return 'password'
    return 'other'


def install_layout(system, project, files):
    """Run the bundled installer from a root-only temporary directory."""
    directory = tempfile.mkdtemp(prefix='cardigan-init-')
    try:
        for name, data in files.items():
            fd = os.open(os.path.join(directory, name), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, 'wb') as out:
                out.write(data)
        entry = os.path.join(directory, 'install-%s-worker.py' % ('macos' if system == 'darwin' else 'linux'))
        for flag in ('--check', '--apply'):
            run([sys.executable, '-IB', entry, '--project', project, flag])
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def mount_of(system, path):
    """The mount point of an existing path, as the installer checks it."""
    if system == 'darwin':
        lines = run(['/bin/df', '-P', path]).splitlines()
        fields = lines[-1].split(None, 5) if len(lines) >= 2 else []
        if len(fields) != 6 or not fields[5].startswith('/'):
            raise Failed('无法确定 %s 所在的卷' % path)
        return fields[5]
    current = path
    while not os.path.ismount(current):
        current = os.path.dirname(current)
    return current


def account_record(name):
    entry = pwd.getpwnam(name)
    return entry.pw_uid, entry.pw_gid, entry.pw_dir


def owned_directory(path, uid, gid, mode):
    info = os.lstat(at(path))
    return (stat.S_ISDIR(info.st_mode) and info.st_uid == uid and info.st_gid == gid
            and stat.S_IMODE(info.st_mode) == mode)


def preflight(plan):
    """All conflicts, before any change. Empty means safe to proceed."""
    system, a, uid, gid = plan['os'], plan['account'], plan['uid'], plan['gid']
    p, problems = paths(plan), []
    if user_taken(name=a):
        problems.append('账号 %s 已存在；不接管已有账号' % a)
    if user_taken(uid=uid):
        problems.append('UID %d 已被占用' % uid)
    if group_taken(name=a):
        problems.append('组 %s 已存在' % a)
    if group_taken(gid=gid):
        problems.append('GID %d 已被占用' % gid)
    if system == 'darwin':
        for kind, attribute, value, what in (('/Users', 'UniqueID', uid, 'UID'), ('/Groups', 'PrimaryGroupID', gid, 'GID')):
            try:
                records = directory_records(kind, attribute)
            except (OSError, subprocess.SubprocessError, Failed):
                problems.append('无法读取本机目录服务的 %s 记录' % kind)
                continue
            for record in records:
                if record[0] == a or record[1:] == [str(value)]:
                    problems.append('本机目录服务已有 %s 或 %s %d' % (a, what, value))
                    break
    else:
        for name in ('groupadd', 'useradd', 'visudo'):
            if tool(name) is None:
                problems.append('找不到 %s' % name)
    for path in (plan['home'], plan['work'], p['binding'], p['sudoers']):
        if os.path.lexists(at(path)):
            problems.append('%s 已存在；请先核对，不覆盖' % path)
    for top in (HOME_PARENT[system], os.path.dirname(p['parent'])):
        try:
            info = os.lstat(at(top))
        except FileNotFoundError:
            problems.append('%s 不存在' % top)
            continue
        if not stat.S_ISDIR(info.st_mode):
            problems.append('%s 不是目录（不跟随符号链接）' % top)
        elif os.statvfs(at(top)).f_flag & os.ST_RDONLY:
            problems.append('%s 所在分区只读' % top)
    if os.path.lexists(at(p['parent'])) and not owned_directory(p['parent'], 0, 0, 0o755):
        problems.append('%s 已存在但不是 root 持有的 0755 目录' % p['parent'])
    if os.path.lexists(at(p['config'])):
        if not owned_directory(p['config'], 0, 0, 0o700):
            problems.append('%s 已存在但不是 root 持有的 0700 目录' % p['config'])
        else:
            for name in sorted(os.listdir(at(p['config']))):
                if name != 'worker.json' and not (name.startswith('worker-') and name.endswith('.json')):
                    continue
                try:
                    with open(os.path.join(at(p['config']), name), encoding='utf-8') as f:
                        same = json.load(f).get('project') == plan['project']
                except (OSError, ValueError, AttributeError):
                    same = True
                if same:
                    problems.append('%s/%s 已登记本项目或无法读取；请先核对' % (p['config'], name))
    if not problems:
        try:
            mount = mount_of(system, at(os.path.dirname(p['parent'])))
        except (OSError, Failed) as error:
            problems.append('无法读取工作根所在的卷：%s' % error)
        else:
            problems.extend(space_problems(system, mount))
    return problems


def free_bytes(path):
    space = os.statvfs(path)
    return space.f_bavail * space.f_frsize


def space_problems(system, mount):
    """C-839: free space where this script and the worker write, not `/`."""
    needs = {}
    for path, minimum in ((mount, MIN_FREE), (HOME_PARENT[system], MIN_FREE),
                          (os.path.dirname(CONFIG_DIR[system]), CONFIG_FREE), (SUDOERS_DIR[system], CONFIG_FREE)):
        if os.path.isdir(at(path)):
            needs[path] = max(minimum, needs.get(path, 0))
    problems = []
    for path, minimum in needs.items():
        try:
            if free_bytes(at(path)) < minimum:
                problems.append('%s 可用空间不足 %s' % (path, size(minimum)))
        except OSError as error:
            problems.append('无法读取 %s 的可用空间：%s' % (path, error))
    return problems


def size(n):
    return '%d GiB' % (n >> 30) if n >= 1 << 30 and n % (1 << 30) == 0 else '%d MiB' % max(1, n >> 20)


def initialise(plan, files, created):
    system, a, uid, gid = plan['os'], plan['account'], plan['uid'], plan['gid']
    home, work, p = plan['home'], plan['work'], paths(plan)

    def make_dir(path, owner, group, mode):
        os.mkdir(at(path), 0o700)
        created.append(path)
        fd = os.open(at(path), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            chown(fd, owner, group)
            os.fchmod(fd, mode)
        finally:
            os.close(fd)

    def write_new(path, data, group, mode):
        fd = os.open(at(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        created.append(path)
        with os.fdopen(fd, 'wb') as out:
            chown(out.fileno(), 0, group)
            os.fchmod(out.fileno(), mode)
            out.write(data)

    # 1. Account.
    if system == 'darwin':
        dscl = '/usr/bin/dscl'
        run([dscl, '.', '-create', '/Groups/' + a])
        created.append('group:' + a)
        run([dscl, '.', '-create', '/Groups/' + a, 'PrimaryGroupID', str(gid)])
        run([dscl, '.', '-create', '/Users/' + a])
        created.append('account:' + a)
        for attribute, value in (('UniqueID', uid), ('PrimaryGroupID', gid), ('NFSHomeDirectory', home),
                                 ('UserShell', '/bin/sh')):
            run([dscl, '.', '-create', '/Users/' + a, attribute, str(value)])
    else:
        run([tool('groupadd'), '--gid', str(gid), a])
        created.append('group:' + a)
        run([tool('useradd'), '--uid', str(uid), '--gid', str(gid), '--home-dir', home, '--no-create-home',
             '--shell', '/bin/sh', a])
        created.append('account:' + a)
    if account_record(a) != (uid, gid, home):
        raise Failed('新账号的 UID、GID 或 HOME 与计划不符')

    # 2. HOME and the work root.
    make_dir(home, 0, gid, 0o750)
    for name in ('.ssh', '.local', '.local/bin'):
        make_dir(home + '/' + name, 0, gid, 0o750)
    for name in ('.config', '.cache', '.local/state', '.local/share'):
        make_dir(home + '/' + name, uid, gid, 0o700)
    if not os.path.lexists(at(p['parent'])):
        make_dir(p['parent'], 0, 0, 0o755)
    make_dir(work, 0, gid, 0o750)

    # 3. SSH public key.
    write_new(p['keys'], (key_line(plan) + '\n').encode('ascii'), gid, 0o640)

    # 4. ADR 0012 markers, installer binding and the private layout.
    write_new(p['project_marker'], json.dumps({'project': plan['project'], 'uid': uid}).encode(), 0, 0o644)
    write_new(p['worker_marker'], json.dumps({'project': plan['project'], 'uid': uid, 'home': home}).encode(), 0, 0o600)
    if not os.path.lexists(at(p['config'])):
        make_dir(p['config'], 0, 0, 0o700)
    mount = mount_of(system, at(work))
    write_new(p['binding'], json.dumps({
        'account': a, 'uid': uid, 'project': plan['project'], 'root': work,
        'mount': mount, 'volume': str(os.statvfs(at(mount)).f_fsid),
        'minimum_free_bytes': {'root': CONFIG_FREE, 'work': MIN_FREE},
        'timeout_ms': TIMEOUT_MS,
    }).encode(), 0, 0o600)
    install_layout(system, plan['project'], {name: files[name] for name in INSTALLERS})

    # 5. The wizard asks `sudo -n -l` as the account.
    ensure_listing(plan, created)


def ensure_listing(plan, created):
    """Some sudo versions ask for a password instead of refusing; only then add the listing default."""
    system, a, p = plan['os'], plan['account'], paths(plan)
    listing = sudo_listing(a)
    if listing == 'password':
        if not os.path.isdir(at(SUDOERS_DIR[system])):
            raise Failed('%s 不存在，无法免去 sudo -l 的密码询问' % SUDOERS_DIR[system])
        if os.path.lexists(at(p['sudoers'])):
            raise Failed('%s 已存在但 sudo -n -l 仍要求密码；请核对，不覆盖' % p['sudoers'])
        staged = p['sudoers'] + '.new'  # sudo skips names containing a dot
        fd = os.open(at(staged), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        created.append(staged)
        with os.fdopen(fd, 'wb') as out:
            chown(out.fileno(), 0, 0)
            os.fchmod(out.fileno(), 0o440)
            out.write(('Defaults:%s listpw=never\n' % a).encode('ascii'))
        run([tool('visudo') or '/usr/sbin/visudo', '-cf', at(staged)])
        os.link(at(staged), at(p['sudoers']))
        created.append(p['sudoers'])
        os.unlink(at(staged))
        created.remove(staged)
        listing = sudo_listing(a)
    if listing != 'denied':
        raise Failed('%s 执行 sudo -n -l 没有得到明确拒绝；请核对 sudo 策略' % a)


# C-1059: the version 2 steps for a machine that already serves another project.

def owner(fd):
    info = os.fstat(fd)
    return info.st_uid, info.st_gid


# wheel and admin on macOS; any other group on Linux.
ADMIN_GROUPS = {0, 80}


def group_gid(name):
    try:
        return grp.getgrnam(name).gr_gid
    except KeyError:
        return None


def group_list(name, gid):
    return os.getgrouplist(name, gid)


def sibling_uid(name):
    try:
        return pwd.getpwnam(name).pw_uid
    except KeyError:
        return None


def now():
    return time.monotonic()


def sleep(seconds):
    time.sleep(seconds)


def read_all(fd, limit=1 << 28):
    data = b''
    while len(data) <= limit:
        chunk = os.read(fd, 1 << 20)
        if not chunk:
            return data
        data += chunk
    raise Failed('文件过大')


def open_chain(base, parts):
    """openat each component without following links; the caller closes the result."""
    fd = os.open(at(base), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except Exception:
        os.close(fd)
        raise


ROOT_HELD = ('', '.ssh', '.local', '.local/bin')
NATIVE = {}


def load_native(data):
    """The embedded worker-primitives.py, for its ACL check; never a copy on the device."""
    if not NATIVE:
        exec(compile(data, 'worker-primitives.py', 'exec'), NATIVE)
    return NATIVE


def acl_safe(fd):
    return NATIVE['acl_safe'](fd)


def entry_owner(directory, name):
    info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    return info.st_uid, info.st_gid


def check_keys(plan, ssh):
    """authorized_keys exactly as this script writes it: root:<group> 0640, one link, the planned line."""
    try:
        fd = os.open('authorized_keys', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=ssh)
    except OSError:
        raise Failed('%s/.ssh/authorized_keys 不存在或不是普通文件' % plan['home'])
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or owner(fd) != (0, plan['gid'])
                or stat.S_IMODE(info.st_mode) != 0o640 or not acl_safe(fd)
                or read_all(fd, 4096) != (key_line(plan) + '\n').encode('ascii')):
            raise Failed('%s/.ssh/authorized_keys 与计划不符；不覆盖' % plan['home'])
    finally:
        os.close(fd)


def repin(plan):
    """Give HOME and its root-held directories back to root when the system handed them to the account.

    Everything is checked before the first change. While the account owned a
    directory it could have planted contents or an ACL, so only a plain owner
    change is repaired: a link, a non-directory, another owner, an ACL, a
    changed authorized_keys or an account-written tool stops the script."""
    opened, drifted = [], []
    try:
        for rel in ROOT_HELD:
            path = plan['home'] + ('/' + rel if rel else '')
            try:
                fd = open_chain(HOME_PARENT[plan['os']], [plan['account']] + (rel.split('/') if rel else []))
            except OSError:
                raise Failed('%s 不是目录或无法打开（不跟随符号链接）' % path)
            opened.append(fd)
            uid, gid = owner(fd)
            if uid not in (0, plan['uid']):
                raise Failed('%s 属于其它账号；请核对' % path)
            if not acl_safe(fd):
                raise Failed('%s 带有 ACL；请核对，不自动修复' % path)
            if (uid, gid, stat.S_IMODE(os.fstat(fd).st_mode)) != (0, plan['gid'], 0o750):
                drifted.append((path, fd))
        if not drifted:
            return []
        check_keys(plan, opened[1])
        bin_fd = opened[3]
        for name in os.listdir(bin_fd):
            info = os.stat(name, dir_fd=bin_fd, follow_symlinks=False)
            if (entry_owner(bin_fd, name)[0] != 0 or not (stat.S_ISLNK(info.st_mode) or stat.S_ISREG(info.st_mode))
                    or (stat.S_ISREG(info.st_mode) and info.st_mode & 0o022)):
                raise Failed('%s/.local/bin/%s 不是 root 持有的工具；请核对，不自动修复' % (plan['home'], name))
        for path, fd in drifted:
            chown(fd, 0, plan['gid'])
            os.fchmod(fd, 0o750)
        return [path for path, _ in drifted]
    finally:
        for fd in opened:
            os.close(fd)


def install_file(directory, name, data, gid, mode=0o750):
    """Install bytes as root:<group> <mode>; replace a different or wrongly owned file atomically."""
    try:
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        info = None
    if info is not None:
        if not stat.S_ISREG(info.st_mode):
            raise Failed('%s 不是普通文件；不覆盖' % name)
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        try:
            current = os.fstat(fd)
            if (owner(fd) == (0, gid) and stat.S_IMODE(current.st_mode) == mode and current.st_nlink == 1
                    and read_all(fd) == data):
                return False
        finally:
            os.close(fd)
    # A unique name: a leftover from an interrupted run never blocks the next one.
    staged = '.%s.%s.cardigan-new' % (name, os.urandom(6).hex())
    fd = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, 'wb') as out:
            chown(out.fileno(), 0, gid)
            os.fchmod(out.fileno(), mode)
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.rename(staged, name, src_dir_fd=directory, dst_dir_fd=directory)
    except Exception:
        try:
            os.unlink(staged, dir_fd=directory)
        except OSError:
            pass
        raise
    return True


def libexec(plan):
    try:
        fd = open_chain(plan['work'], ['libexec'])
    except OSError:
        raise Failed('%s/libexec 不存在或不是目录' % plan['work'])
    if owner(fd) != (0, plan['gid']) or stat.S_IMODE(os.fstat(fd).st_mode) != 0o750:
        os.close(fd)
        raise Failed('%s/libexec 不是 root:%s 0750' % (plan['work'], plan['account']))
    return fd


def refresh_primitives(plan, files):
    """A stale worker-primitives.py would stop the installer; replace it with this release first."""
    if not os.path.lexists(at(plan['work'] + '/libexec/worker-primitives.py')):
        return []
    fd = libexec(plan)
    try:
        return ['worker-primitives.py'] if install_file(fd, 'worker-primitives.py', files['worker-primitives.py'],
                                                        plan['gid']) else []
    finally:
        os.close(fd)


def install_release(plan, files):
    """The control host's helpers and agent tools, never the release unpacked on the device."""
    changed = []
    fd = libexec(plan)
    try:
        for name in HELPERS:
            if install_file(fd, name, files[name], plan['gid']):
                changed.append(name)
        made = False
        try:
            os.mkdir('agent-tools', 0o700, dir_fd=fd)
            made = True
        except FileExistsError:
            pass
        tools = os.open('agent-tools', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        try:
            if not made and owner(tools)[0] != 0:
                raise Failed('%s/libexec/agent-tools 不是 root 持有' % plan['work'])
            if owner(tools) != (0, plan['gid']) or stat.S_IMODE(os.fstat(tools).st_mode) != 0o750:
                chown(tools, 0, plan['gid'])
                os.fchmod(tools, 0o750)
            for name in AGENT_TOOLS:
                if install_file(tools, os.path.basename(name), files[name], plan['gid']):
                    changed.append(name)
        finally:
            os.close(tools)
    finally:
        os.close(fd)
    return changed


def parse_limits(text):
    """`systemctl show` of a user slice; all three limits finite, else None."""
    values = dict(line.split('=', 1) for line in text.splitlines() if '=' in line)
    quota, memory, tasks = (values.get(k, '') for k in ('CPUQuotaPerSecUSec', 'MemoryMax', 'TasksMax'))
    match = re.fullmatch(r'(\d+(?:\.\d+)?)(s|ms|us)', quota)
    if not match or not memory.isdigit() or not tasks.isdigit():
        return None
    usec = float(match.group(1)) * {'s': 1000000, 'ms': 1000, 'us': 1}[match.group(2)]
    limits = {'cpu_percent': int(round(usec / 10000)), 'memory_bytes': int(memory), 'tasks': int(tasks)}
    return limits if all(v > 0 for v in limits.values()) else None


def parse_tasks(text):
    """TasksMax of `systemctl show`: an int, 'infinity', or None when unreadable."""
    values = dict(line.split('=', 1) for line in text.splitlines() if '=' in line)
    tasks = values.get('TasksMax', '')
    if tasks.isdigit() and int(tasks) > 0:
        return int(tasks)
    return 'infinity' if tasks == 'infinity' else None


def slice_tasks(uid):
    try:
        text = run([tool('systemctl') or '/usr/bin/systemctl', 'show', 'user-%d.slice' % uid, '-p', 'TasksMax'])
    except Failed:
        return None
    return parse_tasks(text)


def slice_limits(uid):
    try:
        text = run([tool('systemctl') or '/usr/bin/systemctl', 'show', 'user-%d.slice' % uid,
                    '-p', 'CPUQuotaPerSecUSec', '-p', 'MemoryMax', '-p', 'TasksMax'])
    except Failed:
        return None
    return parse_limits(text)


def apply_limits(plan, created):
    """Linux only: the first sibling's user slice limits, or the documented defaults."""
    if slice_limits(plan['uid']) is not None:
        return None
    source, limits = None, None
    for name in plan['siblings']:
        uid = sibling_uid(name)
        limits = slice_limits(uid) if uid is not None else None
        if limits:
            source = name
            break
    limits = dict(limits or DEFAULT_LIMITS)
    note, documented_tasks = 'limits of ' + source if source else 'documented defaults', False
    if source:
        # systemd gives every user slice the same TasksMax unless one is configured
        # (user-.slice.d/10-defaults.conf: 33%); the new, still unconfigured slice shows it.
        # A sibling value equal to it (or not comparable) was never configured: not copied.
        unconfigured = slice_tasks(plan['uid'])
        if unconfigured is None or limits['tasks'] == unconfigured:
            limits['tasks'] = DEFAULT_LIMITS['tasks']
            note, documented_tasks = note + ', documented TasksMax', True
    directory = '%s/user-%d.slice.d' % (LIMITS_DIR, plan['uid'])
    if not os.path.isdir(at(LIMITS_DIR)):
        raise Failed('%s 不存在，无法设置资源上限' % LIMITS_DIR)
    if not os.path.lexists(at(directory)):
        os.mkdir(at(directory), 0o755)
        created.append(directory)
        fd = os.open(at(directory), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            chown(fd, 0, 0)
            os.fchmod(fd, 0o755)
        finally:
            os.close(fd)
    target = directory + '/50-cardigan-worker.conf'
    if os.path.lexists(at(target)):
        # Written by an earlier run whose reload did not happen: reload, never rewrite.
        fd = os.open(at(target), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            ours = (stat.S_ISREG(os.fstat(fd).st_mode) and owner(fd)[0] == 0
                    and read_all(fd, 4096).startswith(b'# cardigan worker add: '))
        finally:
            os.close(fd)
        if not ours:
            raise Failed('%s 已存在但上限未生效；请核对，不覆盖' % target)
        run([tool('systemctl') or '/usr/bin/systemctl', 'daemon-reload'])
        return None
    text = ('# cardigan worker add: %s\n[Slice]\nCPUQuota=%d%%\nMemoryMax=%d\nTasksMax=%d\n'
            % (note, limits['cpu_percent'], limits['memory_bytes'], limits['tasks']))
    fd = os.open(at(target), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    created.append(target)
    with os.fdopen(fd, 'wb') as out:
        chown(out.fileno(), 0, 0)
        os.fchmod(out.fileno(), 0o644)
        out.write(text.encode('ascii'))
    run([tool('systemctl') or '/usr/bin/systemctl', 'daemon-reload'])
    return source or 'default', limits, documented_tasks


def link_tools(plan):
    """Link (or copy) the root-held tools of the first sibling's ~/.local/bin; never replace an entry."""
    parent = HOME_PARENT[plan['os']]
    for name in plan['siblings']:
        try:
            source = open_chain(parent, [name, '.local', 'bin'])
        except OSError:
            continue
        try:
            if owner(source)[0] != 0:
                continue
            home = parent + '/' + name
            target = open_chain(parent, [plan['account'], '.local', 'bin'])
            done = []
            try:
                for entry in sorted(os.listdir(source)):
                    if not TOOL_NAME.fullmatch(entry):
                        continue
                    try:
                        os.stat(entry, dir_fd=target, follow_symlinks=False)
                        continue
                    except FileNotFoundError:
                        pass
                    info = os.stat(entry, dir_fd=source, follow_symlinks=False)
                    if stat.S_ISLNK(info.st_mode):
                        link = os.readlink(entry, dir_fd=source)
                        if not os.path.isabs(link) or link == home or link.startswith(home + '/'):
                            continue
                        os.symlink(link, entry, dir_fd=target)
                        done.append(entry)
                    elif stat.S_ISREG(info.st_mode) and not info.st_mode & 0o022:
                        fd = os.open(entry, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=source)
                        try:
                            if owner(fd)[0] != 0:
                                continue
                            data = read_all(fd)
                        finally:
                            os.close(fd)
                        install_file(target, entry, data, plan['gid'])
                        done.append(entry)
            finally:
                os.close(target)
            return name, done
        finally:
            os.close(source)
    return None, []


def wait_login(plan):
    """macOS hands HOME to a new account on its first SSH login; wait for it and give HOME back to root."""
    print('等待控制主机第一次 SSH 登录（最多 %d 分钟；运行 cardigan worker add 的终端会自动继续检查）…'
          % (WAIT_LOGIN_SECONDS // 60), flush=True)
    deadline = now() + WAIT_LOGIN_SECONDS
    while now() < deadline:
        fixed = repin(plan)
        if fixed:
            sleep(WAIT_POLL_SECONDS)
            return fixed + [path for path in repin(plan) if path not in fixed]
        sleep(WAIT_POLL_SECONDS)
    return None


def read_root_json(path, mode):
    fd = os.open(at(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or owner(fd)[0] != 0 or stat.S_IMODE(info.st_mode) != mode:
            return None
        return json.loads(os.read(fd, 65536).decode('utf-8'))
    except ValueError:
        return None
    finally:
        os.close(fd)


def converge_preflight(plan):
    """A version 2 rerun: only an account that is exactly the planned one, set up by this script."""
    a, p, problems = plan['account'], paths(plan), []
    try:
        record = account_record(a)
    except KeyError:
        record = None
    if record != (plan['uid'], plan['gid'], plan['home']):
        return ['账号 %s 已存在，但 UID、GID 或 HOME 与计划不符；不接管已有账号' % a]
    if group_gid(a) != plan['gid']:
        problems.append('组 %s 不存在或 GID 与计划不符' % a)
    extra = set(group_list(a, plan['gid'])) - {plan['gid']}
    if plan['os'] == 'darwin':
        extra &= ADMIN_GROUPS  # macOS adds its implicit built-in groups to every account
    if extra:
        problems.append('账号 %s 加入了其它组（%s）；请核对' % (a, '、'.join(str(g) for g in sorted(extra))))
    if sudo_listing(a) == 'other':
        problems.append('%s 执行 sudo -n -l 没有得到明确拒绝；请核对 sudo 策略' % a)
    expected = (
        (p['project_marker'], 0o644, {'project': plan['project'], 'uid': plan['uid']}),
        (p['worker_marker'], 0o600, {'project': plan['project'], 'uid': plan['uid'], 'home': plan['home']}),
    )
    for path, mode, value in expected:
        try:
            if read_root_json(path, mode) != value:
                problems.append('%s 与计划不符；请核对' % path)
        except OSError:
            problems.append('%s 不存在或无法读取；请核对' % path)
    try:
        binding = read_root_json(p['binding'], 0o600)
    except OSError:
        binding = None
    if not isinstance(binding, dict) or [binding.get(k) for k in ('account', 'uid', 'project', 'root')] != [
            a, plan['uid'], plan['project'], plan['work']]:
        problems.append('%s 与计划不符或不存在；请核对' % p['binding'])
    try:
        ssh = open_chain(HOME_PARENT[plan['os']], [a, '.ssh'])
    except OSError:
        problems.append('%s/.ssh 不是目录或无法打开' % plan['home'])
    else:
        try:
            check_keys(plan, ssh)
        except Failed as error:
            problems.append(str(error))
        finally:
            os.close(ssh)
    return problems


def paired_steps(plan, files, created, report):
    """Steps 6-8 of a version 2 plan, after the account and layout exist."""
    changed = install_release(plan, files)
    report.append('已按控制主机当前发行版安装：%s' % '、'.join(changed) if changed else 'helper 和 agent-tools 已是当前版本')
    if plan['os'] == 'linux':
        limits = apply_limits(plan, created)
        if limits is None:
            report.append('user-%d.slice 已有资源上限，未改动' % plan['uid'])
        else:
            source, values, documented_tasks = limits
            report.append('已设置 user-%d.slice：CPUQuota=%d%%、MemoryMax=%d、TasksMax=%d（%s）' % (
                plan['uid'], values['cpu_percent'], values['memory_bytes'], values['tasks'],
                ('照同机账号 ' + source + ('；它的 TasksMax 没有配置过（同 systemd 默认值或无法比对），任务数用文档默认值' if documented_tasks else ''))
                if source != 'default' else '没有同机账号的上限，用文档默认值'))
    sibling, linked = link_tools(plan)
    if linked:
        report.append('已从 %s 链接工具：%s' % (sibling, '、'.join(linked)))


def cleanup_hint(system, created):
    lines = []
    names = [item.split(':', 1) for item in created if ':' in item and not item.startswith('/')]
    files = [item for item in created if item.startswith('/')]
    tops = [f for f in files if not any(f != other and f.startswith(other + '/') for other in files)]
    for path in reversed(tops):
        lines.append('sudo rm -r -- %s' % path)
    for kind, name in reversed(names):
        if system == 'darwin':
            lines.append('sudo dscl . -delete /%s/%s' % ('Users' if kind == 'account' else 'Groups', name))
        else:
            lines.append('sudo %s %s' % ('userdel' if kind == 'account' else 'groupdel', name))
    return lines


def main(argv):
    try:
        plan, files = load(PLAN, FILES)
    except (Invalid, ValueError, TypeError) as error:
        print('初始化脚本内容无效（%s），请回到 Workbench 重新生成。' % error, file=sys.stderr)
        return 2
    if argv == ['--list']:
        for number, item in enumerate(actions(plan), 1):
            print('%d. %s' % (number, item))
        return 0
    if argv:
        print('用法：sudo python3 -IB <本脚本>（或 --list 只列出将做的操作）', file=sys.stderr)
        return 2
    if current_os() != plan['os']:
        print('这份初始化脚本是给 %s 生成的，与本机系统不符。' % plan['os'], file=sys.stderr)
        return 2
    if not is_root():
        print('需要用 sudo 运行。', file=sys.stderr)
        return 2
    if plan['version'] == 2:
        load_native(files['worker-primitives.py'])
    rerun = plan['version'] == 2 and user_taken(name=plan['account'])
    try:
        problems = converge_preflight(plan) if rerun else preflight(plan)
    except Exception as error:  # nothing has changed yet
        print('检查本机失败（%s），未做任何改动。' % type(error).__name__, file=sys.stderr)
        return 3
    if problems:
        print('发现冲突，未做任何改动：', file=sys.stderr)
        for problem in problems:
            print('  - ' + problem, file=sys.stderr)
        return 3
    created, report = [], []
    try:
        if rerun:
            fixed = repin(plan)
            if fixed:
                report.append('已把 %s 改回 root:%s 0750' % ('、'.join(fixed), plan['account']))
            replaced = refresh_primitives(plan, files)
            if replaced:
                report.append('已替换过期的 worker-primitives.py')
            install_layout(plan['os'], plan['project'], {name: files[name] for name in INSTALLERS})
            ensure_listing(plan, created)
        else:
            initialise(plan, files, created)
        if plan['version'] == 2:
            paired_steps(plan, files, created, report)
            if plan['os'] == 'darwin' and not rerun:
                fixed = wait_login(plan)
                report.append('已把 %s 改回 root:%s 0750' % ('、'.join(fixed), plan['account']) if fixed else
                              '没有等到第一次登录；登录后若检查停在目录，再运行一次本命令')
    except Exception as error:  # report what exists now; never undo silently
        print('初始化失败：%s' % (error if isinstance(error, Failed) else type(error).__name__), file=sys.stderr)
        if created:
            print('已创建以下内容，核对后可按需手工删除再重试：', file=sys.stderr)
            for line in cleanup_hint(plan['os'], created):
                print('  ' + line, file=sys.stderr)
        return 1
    for line in report:
        print(line)
    print('%s：账号 %s（UID %d），工作根 %s。' % ('核对完成' if rerun else '初始化完成', plan['account'], plan['uid'],
                                          plan['work']))
    return 0


def remove_self(argv):
    """Delete this script when it was run from a file; stdin leaves nothing."""
    path = sys.argv[0] if sys.argv else ''
    if argv == ['--list'] or path in ('', '-', '-c'):
        return
    try:
        if stat.S_ISREG(os.lstat(path).st_mode):
            os.unlink(path)
    except OSError:
        pass


if __name__ == '__main__':
    code = 2
    try:
        code = main(sys.argv[1:])
    finally:
        remove_self(sys.argv[1:])
    sys.exit(code)
