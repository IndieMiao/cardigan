"""C-743: remove released Assignments' run directories; C-935: or only their
`temporary` part, and measure the run directories. Shipped inline (python3 -c).

Input (stdin JSON): {"root": "<abs>/runs/<project>", "names": ["A-1", ...],
"budget_ms": n, "preview": bool, "part": "temporary" (optional),
"in_use": bool (optional)}, or {"root": ..., "action": "measure",
"budget_ms": n}. The host chose every name; this process only accepts
Assignment-shaped names directly under the fixed root. Never follows a
symlink, never leaves the root's file system, prints only names and counts.

With "in_use", a name that any process visible to this account still uses
(its working directory, an open file, an argument or its environment names
`<root>/<A>`) is left alone; when processes cannot be read nothing is removed.
"""
import json
import os
import re
import stat
import subprocess
import sys
import time

DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
NAME = re.compile(r'A-[1-9][0-9]*')
PART = 'temporary'


class OutOfTime(Exception):
    pass


def require(ok):
    if not ok:
        raise ValueError('rejected')


def walk(path):
    require(type(path) is str and os.path.isabs(path) and os.path.normpath(path) == path and path != '/')
    fd = os.open('/', DIR)
    try:
        for part in path.split('/')[1:]:
            child = os.open(part, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except Exception:
        os.close(fd)
        raise


def users(root):
    """C-935: names under root that a process uses; raises when unreadable."""
    pattern = re.compile(re.escape(root) + r'/(A-[1-9][0-9]*)(?![A-Za-z0-9._-])')
    texts = []
    me = os.getpid()
    if sys.platform.startswith('linux'):
        for pid in os.listdir('/proc'):
            if not pid.isdigit() or int(pid) == me:
                continue
            base = '/proc/' + pid
            for link in ('cwd', 'root'):
                try:
                    texts.append(os.readlink(base + '/' + link))
                except OSError:
                    pass
            for name in ('cmdline', 'environ'):
                try:
                    with open(base + '/' + name, 'rb') as f:
                        texts.append(f.read().replace(b'\0', b'\n').decode('utf-8', 'replace'))
                except OSError:
                    pass
            try:
                fds = os.listdir(base + '/fd')
            except OSError:
                continue
            for fd in fds:
                try:
                    texts.append(os.readlink(base + '/fd/' + fd))
                except OSError:
                    pass
    else:
        def run(argv, ok):
            out = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, timeout=60)
            require(out.returncode in ok and out.stdout)
            return out.stdout.decode('utf-8', 'replace')
        # Arguments and (own processes') environment, then cwd and open files.
        texts.append(run(['/bin/ps', '-ww', '-E', '-ax', '-o', 'pid=,command='], (0,)))
        texts.append(run(['/usr/sbin/lsof', '-w', '-n', '-P', '-u', str(os.getuid()), '-F', 'n'], (0, 1)))
    found = set()
    for text in texts:
        for match in pattern.finditer(text):
            found.add(match.group(1))
    return found


class Pass:
    def __init__(self, dev, deadline, preview):
        self.dev, self.deadline, self.preview = dev, deadline, preview
        self.partial = False

    def tick(self):
        if time.monotonic() > self.deadline:
            raise OutOfTime()

    def clear(self, fd):
        """Remove everything inside the open directory; return bytes freed."""
        freed = 0
        with os.scandir(fd) as entries:
            names = [e.name for e in entries]
        for name in names:
            self.tick()
            try:
                st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            try:
                if stat.S_ISDIR(st.st_mode):
                    if st.st_dev != self.dev:
                        self.partial = True  # A mount point is never ours to empty.
                        continue
                    child = os.open(name, DIR, dir_fd=fd)
                    try:
                        cst = os.fstat(child)
                        require((cst.st_dev, cst.st_ino) == (st.st_dev, st.st_ino))
                        if not self.preview and cst.st_uid == os.getuid() and stat.S_IMODE(cst.st_mode) & 0o700 != 0o700:
                            os.fchmod(child, stat.S_IMODE(cst.st_mode) | 0o700)  # Read-only caches.
                        freed += self.clear(child)
                    finally:
                        os.close(child)
                    if not self.preview:
                        os.rmdir(name, dir_fd=fd)
                    freed += st.st_blocks * 512
                else:
                    if not self.preview:
                        os.unlink(name, dir_fd=fd)
                    if st.st_nlink <= 1:
                        freed += st.st_blocks * 512
            except OutOfTime:
                raise
            except (OSError, ValueError):
                self.partial = True  # Another account's entry; the other pass or next round.
        return freed


def remove(parent, name, st, work):
    """Empty and remove the directory `name` (stat `st`) under `parent`."""
    fd = os.open(name, DIR, dir_fd=parent)
    try:
        fst = os.fstat(fd)
        require((fst.st_dev, fst.st_ino) == (st.st_dev, st.st_ino))
        freed = work.clear(fd)
    finally:
        os.close(fd)
    if work.preview:
        return 'preview', freed
    if work.partial:
        return 'partial', freed
    try:
        os.rmdir(name, dir_fd=parent)
        return 'removed', freed + st.st_blocks * 512
    except OSError:
        return 'emptied', freed  # The leaf belongs to the host account.


def part_of(root, name, st, work):
    """C-935: remove only `<name>/temporary`; the rest of the run directory stays."""
    fd = os.open(name, DIR, dir_fd=root)
    try:
        fst = os.fstat(fd)
        require((fst.st_dev, fst.st_ino) == (st.st_dev, st.st_ino))
        try:
            pst = os.stat(PART, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            return 'absent', 0
        if not stat.S_ISDIR(pst.st_mode) or pst.st_dev != work.dev:
            return 'skipped', 0
        return remove(fd, PART, pst, work)
    finally:
        os.close(fd)


def main(req):
    require(type(req) is dict and type(req.get('names')) is list and len(req['names']) <= 100000)
    require(all(type(n) is str and NAME.fullmatch(n) for n in req['names']))
    budget = req.get('budget_ms', 60000)
    require(type(budget) is int and 0 < budget <= 600000)
    preview = req.get('preview', False) is True
    part = req.get('part')
    require(part in (None, PART))
    deadline = time.monotonic() + budget / 1000
    results, complete = [], True
    try:
        root = walk(req['root'])
    except FileNotFoundError:
        return {'results': [], 'complete': True}
    try:
        rst = os.fstat(root)
        present = set(os.listdir(root))
        wanted = sorted(set(req['names']) & present, key=lambda n: int(n[2:]))
        busy = users(req['root']) if wanted and req.get('in_use') is True else set()
        for name in wanted:
            if time.monotonic() > deadline:
                complete = False
                break
            if name in busy:
                results.append({'name': name, 'state': 'in_use', 'freed_bytes': 0})
                continue
            try:
                st = os.stat(name, dir_fd=root, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if not stat.S_ISDIR(st.st_mode) or st.st_dev != rst.st_dev:
                results.append({'name': name, 'state': 'skipped', 'freed_bytes': 0})
                continue
            work = Pass(rst.st_dev, deadline, preview)
            freed, state = 0, 'removed'
            try:
                if part:
                    state, freed = part_of(root, name, st, work)
                else:
                    state, freed = remove(root, name, st, work)
            except OutOfTime:
                state, complete = 'partial', False
            except (OSError, ValueError):
                state = 'partial'
            results.append({'name': name, 'state': state, 'freed_bytes': freed})
            if not complete:
                break
    finally:
        os.close(root)
    return {'results': results, 'complete': complete}


class Sizer:
    """C-935: allocated bytes of a tree, each multiply linked file once."""

    def __init__(self, dev, deadline):
        self.dev, self.deadline, self.seen = dev, deadline, set()

    def entry(self, st):
        if not stat.S_ISDIR(st.st_mode) and st.st_nlink > 1:
            key = (st.st_dev, st.st_ino)
            if key in self.seen:
                return 0
            self.seen.add(key)
        return st.st_blocks * 512

    def tree(self, fd, skip=None):
        total = 0
        try:
            with os.scandir(fd) as entries:
                names = [e.name for e in entries]
        except OSError:
            return 0  # Another account's private directory.
        for name in names:
            if time.monotonic() > self.deadline:
                raise OutOfTime()
            if name == skip:
                continue
            try:
                st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except OSError:
                continue
            total += self.entry(st)
            if not stat.S_ISDIR(st.st_mode) or st.st_dev != self.dev:
                continue
            try:
                child = os.open(name, DIR, dir_fd=fd)
            except OSError:
                continue
            try:
                total += self.tree(child)
            finally:
                os.close(child)
        return total


def measure(req):
    budget = req.get('budget_ms', 60000)
    require(type(budget) is int and 0 < budget <= 600000)
    sizer = None
    usage, total, complete = [], 0, True
    try:
        root = walk(req['root'])
    except FileNotFoundError:
        return {'usage': [], 'total_bytes': 0, 'complete': True}
    try:
        sizer = Sizer(os.fstat(root).st_dev, time.monotonic() + budget / 1000)
        names = sorted(os.listdir(root), key=lambda n: (0, int(n[2:])) if NAME.fullmatch(n) else (1, 0))
        for name in names:
            try:
                st = os.stat(name, dir_fd=root, follow_symlinks=False)
            except OSError:
                continue
            try:
                own = sizer.entry(st)
                temporary = 0
                if stat.S_ISDIR(st.st_mode) and st.st_dev == sizer.dev:
                    fd = os.open(name, DIR, dir_fd=root)
                    try:
                        own += sizer.tree(fd, PART)
                        try:
                            pst = os.stat(PART, dir_fd=fd, follow_symlinks=False)
                        except FileNotFoundError:
                            pst = None
                        if pst is not None:
                            temporary = sizer.entry(pst)
                            if stat.S_ISDIR(pst.st_mode) and pst.st_dev == sizer.dev:
                                child = os.open(PART, DIR, dir_fd=fd)
                                try:
                                    temporary += sizer.tree(child)
                                finally:
                                    os.close(child)
                    finally:
                        os.close(fd)
            except OutOfTime:
                complete = False
                break
            except OSError:
                continue
            total += own + temporary
            if NAME.fullmatch(name):
                usage.append([name, own + temporary, temporary])
    finally:
        os.close(root)
    return {'usage': usage, 'total_bytes': total, 'complete': complete}


if __name__ == '__main__':
    try:
        request = json.load(sys.stdin)
        require(type(request) is dict)
        reply = measure(request) if request.get('action') == 'measure' else main(request)
        print(json.dumps(reply, separators=(',', ':')))
    except Exception:
        sys.exit(1)  # Never export paths, file names inside runs, or error details.
