"""Synthetic filesystem and mocked ownership/installer only; never run sudo or touch a real worker."""
from pathlib import Path
import base64
import hashlib
import io
import json
import os
import runpy
import shutil
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


module = runpy.run_path(str(Path(__file__).resolve().parents[3] / 'deploy/manual-worker-upgrade.py'))
upgrade = module['upgrade_files']
names = module['HELPERS']
tools = module['TOOLS']
digest = module['digest']


def installed(path):
    return digest(path) if path.exists() else None


class UpgradeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.release, self.live, self.lib, self.work = [self.root / d for d in ('release', 'deploy', 'lib', 'private')]
        for d in (self.release, self.live, self.lib, self.work):
            d.mkdir()
        for n in names:
            (self.release / n).write_text('new-' + n)
            (self.lib / n).write_text('old-' + n)
        (self.release / 'extra').write_text('new-release')
        (self.release / 'agent-tools').mkdir()
        for n in tools:
            (self.release / n).write_text('new-' + n)
        # Mirror unpack()'s modes for this archive of non-executable files.
        self.release.chmod(0o755)
        for entry in self.release.rglob('*'):
            entry.chmod(0o755 if entry.is_dir() else 0o644)
        (self.live / 'previous').write_text('leave-intact')
        self.cfg = {'project': 'sample', 'rev': 'c' * 40, 'manifest': {
            p.relative_to(self.release).as_posix(): digest(p) for p in self.release.rglob('*') if p.is_file()}}
        self.backup = self.root / ('deploy.bak-' + 'c' * 12 + '-' + hashlib.sha256(b'sample').hexdigest()[:20])
        owner = self.root.stat()
        # Root ownership of the tools directory is covered by test_tool_directory_requires_root.
        m = mock.patch.dict(upgrade.__globals__, DEPLOY_OWNER=(owner.st_uid, owner.st_gid),
                            tool_directory=lambda lib, gid: (lib / 'agent-tools').mkdir(exist_ok=True),
                            migrate_bootstrap=lambda release, project: self.migrated.append(project))
        self.migrated = []
        m.start(); self.addCleanup(m.stop)
        self.calls = []
        for command in ('os.chown', 'os.fchown'):
            m = mock.patch(command)
            m.start()
            self.addCleanup(m.stop)

    def run_upgrade(self, platform, fail=False):
        self.cfg['os'] = platform
        def installer(flag):
            self.assertEqual((self.live / 'extra').read_text(), 'new-release')
            self.assertEqual((self.backup / 'previous').read_text(), 'leave-intact')
            self.calls.append(flag)
            if platform == 'linux':
                self.assertFalse((self.lib / names[0]).exists())
                self.assertEqual((self.lib / names[1]).read_text(), 'old-' + names[1])
                if flag == '--apply':
                    (self.lib / names[0]).write_bytes((self.live / names[0]).read_bytes())
            else:
                self.assertTrue(all(digest(self.lib / n) == self.cfg['manifest'][n] for n in names))
            if fail:
                raise ValueError('check_failed')
        upgrade(self.work, self.release, self.live, self.lib, 123, self.cfg, installed, installer, lambda _: True)

    def test_tool_directory_requires_root(self):
        with self.assertRaisesRegex(ValueError, 'unsafe_agent_tools_directory'):
            module['tool_directory'](self.lib, 123)

    def test_enrolled_v1_entry_is_migrated_to_the_verified_release(self):
        boot = self.root / 'cardigan-helper-upgrade'
        tagged = boot.with_name(boot.name + '-' + hashlib.sha256(b'sample').hexdigest()[:20])
        files = module['BOOTSTRAP_FILES']
        for d, project in ((boot, 'other'), (tagged, 'sample')):
            d.mkdir(mode=0o700)
            (d / 'project').write_text(project + '\n')
            for n in files:
                (d / n).write_text('v1-' + n)
                (self.release / n).write_text('v2-' + n)
        real, real_fstat = Path.lstat, os.fstat
        def root_owned(s):
            return os.stat_result((s.st_mode, s.st_ino, s.st_dev, s.st_nlink, 0, 0, *tuple(s)[6:]))
        with mock.patch.object(Path, 'lstat', lambda path: root_owned(real(path))), \
                mock.patch('os.fstat', lambda fd: root_owned(real_fstat(fd))):
            module['migrate_bootstrap'](self.release, 'sample', boot)
            for n in files:
                self.assertEqual((tagged / n).read_text(), 'v2-' + n)
                self.assertEqual((tagged / n).stat().st_mode & 0o777, 0o400)
                self.assertEqual((boot / n).read_text(), 'v1-' + n)  # Another project's entry.
            # C-599: a tagged entry naming another project is never rewritten.
            (tagged / 'project').write_text('other\n')
            for n in files:
                (tagged / n).chmod(0o600)
                (tagged / n).write_text('v1-' + n)
            out = io.StringIO()
            with mock.patch('sys.stdout', out), \
                    self.assertRaisesRegex(ValueError, 'helper_upgrade_entry_project_mismatch'):
                module['migrate_bootstrap'](self.release, 'sample', boot)
            self.assertEqual([(tagged / n).read_text() for n in files], ['v1-' + n for n in files])
            self.assertNotIn('迁移', out.getvalue())
            # The project file is never followed through a link.
            (tagged / 'project').unlink()
            (tagged / 'project').symlink_to(boot / 'project')
            with self.assertRaises(OSError):
                module['migrate_bootstrap'](self.release, 'sample', boot)
            (tagged / 'project').unlink()
            (tagged / 'project').write_text('sample\n')
            tagged.chmod(0o755)
            with self.assertRaisesRegex(ValueError, 'unsafe_helper_upgrade_entry'):
                module['migrate_bootstrap'](self.release, 'sample', boot)

    def test_conflicting_project_entry_fails_the_whole_upgrade(self):
        # C-599: this project's own entry naming another project is not a skip.
        entries = Path(tempfile.mkdtemp(dir=self.root))
        boot = entries / 'cardigan-helper-upgrade'
        tagged = boot.with_name(boot.name + '-' + hashlib.sha256(b'sample').hexdigest()[:20])
        tagged.mkdir(mode=0o700)
        (tagged / 'project').write_text('other\n')
        for n in module['BOOTSTRAP_FILES']:
            (tagged / n).write_text('v1-' + n)
        real, real_fstat = Path.lstat, os.fstat
        def root_owned(s):
            return os.stat_result((s.st_mode, s.st_ino, s.st_dev, s.st_nlink, 0, 0, *tuple(s)[6:]))
        def entry_lstat(path):
            s = real(path)
            return root_owned(s) if entries in path.parents else s
        out = io.StringIO()
        with mock.patch.dict(upgrade.__globals__, migrate_bootstrap=lambda release, project:
                             module['migrate_bootstrap'](release, project, boot)), \
                mock.patch.object(Path, 'lstat', entry_lstat), \
                mock.patch('os.fstat', lambda fd: root_owned(real_fstat(fd))), \
                mock.patch('sys.stdout', out), \
                self.assertRaisesRegex(ValueError, 'helper_upgrade_entry_project_mismatch'):
            self.run_upgrade('linux')
        self.assertNotIn('升级完成', out.getvalue())
        self.assertEqual([(tagged / n).read_text() for n in module['BOOTSTRAP_FILES']],
                         ['v1-' + n for n in module['BOOTSTRAP_FILES']])

    def test_linux(self):
        self.run_upgrade('linux')
        self.assertEqual(self.migrated, ['sample'])
        for n in tools:
            self.assertEqual(digest(self.lib / n), self.cfg['manifest'][n])
            self.assertEqual((self.lib / n).stat().st_mode & 0o777, 0o750)
        self.assertEqual(self.calls, ['--check', '--apply'])
        self.assertEqual((self.work / names[0]).read_text(), 'old-' + names[0])
        self.assertTrue(all(digest(self.lib / n) == self.cfg['manifest'][n] for n in names))
        self.assertEqual((self.lib / names[1]).stat().st_mode & 0o777, 0o750)

    def test_mac(self):
        self.run_upgrade('darwin')
        self.assertEqual(self.calls, ['--check'])
        for n in names:
            self.assertEqual((self.lib / (n + '.bak-' + 'c' * 12)).read_text(), 'old-' + n)
        with self.assertRaisesRegex(ValueError, 'existing_deploy_backup'):
            self.run_upgrade('darwin')

    def test_same_release_second_binding_keeps_first_backup(self):
        self.run_upgrade('darwin')
        self.cfg['project'] = 'other'
        other = self.root / 'other-lib'; other.mkdir()
        for name in names:
            (other / name).write_text('old-other')
        original = self.live.stat().st_ino
        with mock.patch.dict(upgrade.__globals__, exchange_directories=mock.Mock(side_effect=AssertionError)):
            upgrade(self.work, self.release, self.live, other, 124, self.cfg, installed, lambda _: None, lambda _: True)
        self.assertEqual(original, self.live.stat().st_ino)
        self.assertEqual(len(list(self.root.glob('deploy.bak-*'))), 1)
        self.assertEqual((self.backup / 'previous').read_text(), 'leave-intact')
        for n in names:
            self.assertEqual((other / n).read_text(), 'new-' + n)
            self.assertEqual((self.lib / (n + '.bak-' + 'c' * 12)).read_text(), 'old-' + n)

    def test_interruption_on_either_side_of_exchange_keeps_shared_entry(self):
        with mock.patch.dict(upgrade.__globals__, exchange_directories=mock.Mock(side_effect=InterruptedError)):
            with self.assertRaises(InterruptedError):
                self.run_upgrade('darwin')
        self.assertEqual((self.live / 'previous').read_text(), 'leave-intact')
        # Another binding can stage and exchange without using the failed one's work or backups.
        self.cfg['project'] = 'other'
        lib = self.root / 'other-lib'; lib.mkdir()
        for n in names:
            (lib / n).write_text('other')
        with mock.patch.object(Path, 'rename', side_effect=InterruptedError):
            with self.assertRaises(InterruptedError):
                upgrade(self.work, self.release, self.live, lib, 124, self.cfg, installed, lambda _: None, lambda _: True)
        self.assertEqual({p.relative_to(self.live).as_posix(): digest(p) for p in self.live.rglob('*') if p.is_file()}, self.cfg['manifest'])
        self.assertTrue(any((p / 'previous').is_file() for p in self.root.glob('deploy.new-*')))
        self.assertTrue(all((lib / n).read_text() == 'other' for n in names))

    def test_old_release_stage_or_backup_requires_operator(self):
        for name in ('deploy.new-', 'deploy.bak-'):
            path = self.root / (name + 'c' * 12)
            path.mkdir()
            with self.assertRaisesRegex(ValueError, 'existing_deploy_backup'):
                self.run_upgrade('darwin')
            path.rmdir()
        self.assertTrue((self.live / 'previous').is_file())

    def test_installer_check_fails(self):
        with self.assertRaisesRegex(ValueError, 'check_failed'):
            self.run_upgrade('linux', True)
        self.assertEqual(self.calls, ['--check'])
        self.assertTrue((self.work / names[0]).is_file())
        self.assertTrue((self.backup / 'previous').is_file())
        self.assertEqual((self.lib / names[1]).read_text(), 'old-' + names[1])

    def test_digest_mismatch_before_switch(self):
        (self.release / names[1]).write_text('bad')
        with self.assertRaisesRegex(ValueError, 'deploy_copy_digest'):
            self.run_upgrade('darwin')
        self.assertFalse(self.backup.exists())
        self.assertTrue((self.live / 'previous').is_file())
        self.assertEqual(self.calls, [])

    def test_archive_members_and_count(self):
        archive = self.root / 'archive'
        with tarfile.open(archive, 'w:gz') as tar:
            tar.add(self.release, arcname='deploy')
        for i, manifest in enumerate(({}, {**self.cfg['manifest'], 'missing': 'digest'}, self.cfg['manifest'])):
            dest = self.root / str(i)
            dest.mkdir()
            if i < 2:
                with self.assertRaises(ValueError):
                    module['unpack'](archive, dest, manifest)
            else:
                module['unpack'](archive, dest, manifest)
                self.assertEqual(digest(dest / 'deploy' / names[0]), manifest[names[0]])

    def test_nested_executable_agent_tools_ship_with_the_release(self):
        # C-595: the unchanged template ships the prebuilt agent tools in a nested,
        # executable directory, verified against the manifest like every release file.
        source = Path(__file__).resolve().parents[3] / 'deploy' / 'agent-tools'
        tools = ('download-attachment.mjs', 'upload-evidence.mjs')
        staged = self.root / 'staged' / 'deploy'
        (staged / 'agent-tools').mkdir(parents=True)
        for name in tools:
            (staged / 'agent-tools' / name).write_bytes((source / name).read_bytes())
            (staged / 'agent-tools' / name).chmod(0o755)
        for n in names:
            (staged / n).write_text('new-' + n)
        manifest = {p.relative_to(staged).as_posix(): digest(p) for p in staged.rglob('*') if p.is_file()}
        archive = self.root / 'deploy.tar.gz'
        with tarfile.open(archive, 'w:gz') as tar:
            tar.add(staged, arcname='deploy')
        dest = self.root / 'unpacked'
        dest.mkdir()
        module['unpack'](archive, dest, manifest)
        self.cfg.update(manifest=manifest, os='darwin')
        upgrade(self.work, dest / 'deploy', self.live, self.lib, 123, self.cfg, installed, lambda _: None, lambda _: True)
        for name in tools:
            path = self.live / 'agent-tools' / name
            self.assertEqual(digest(path), manifest['agent-tools/' + name])
            self.assertEqual(path.stat().st_mode & 0o777, 0o755)
        self.assertEqual((self.backup / 'previous').read_text(), 'leave-intact')


class LayoutTest(unittest.TestCase):
    """C-1002: the operator command locates the release from the machine's own binding."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name) / 'private'
        self.work.mkdir(mode=0o700)
        staged = Path(tmp.name) / 'staged' / 'deploy'
        staged.mkdir(parents=True)
        (staged / 'agent-tools').mkdir()
        for n in (*names, *tools, 'install-macos-worker.py', 'install-linux-worker.py'):
            (staged / n).write_text('release-' + n)
        self.manifest = {p.relative_to(staged).as_posix(): digest(p) for p in staged.rglob('*') if p.is_file()}
        with tarfile.open(self.work / 'deploy.tar.gz', 'w:gz') as tar:
            tar.add(staged, arcname='deploy')
        self.lock_dir = Path(tmp.name)
        self.sandbox = Path(tmp.name) / 'sandbox'

    def run_layout(self, root, deploy, os_name='linux', install=False):
        shutil.rmtree(self.work / 'deploy', ignore_errors=True)
        b = {'project': 'sample', 'account': 'cg_sample', 'root': root, 'gid': 1001, 'os': os_name,
             'deploy': deploy, 'manifest': self.manifest, 'rev': 'c' * 40,
             'bundleSha': digest(self.work / 'deploy.tar.gz')}
        cfg = {'project': 'sample', 'account': 'cg_sample', 'root': root, 'uid': 1001}
        self.locked, self.protected, self.calls = [], [], []
        installer = {
            'binding_inventory': lambda system: [],
            'select_binding': lambda inventory, project: (Path('/etc/cardigan/worker-sample.json'), cfg),
            'trusted_json': lambda path: {'project': 'sample', 'uid': 1001, 'home': '/home/cg_sample'},
            'protected': self.protected.append,
        }
        def directory(path, flags):
            self.locked.append(path)
            return os.open(self.lock_dir, os.O_RDONLY)
        native = {'directory': directory, 'acl_safe': lambda fd: True}
        fake_runpy = SimpleNamespace(run_path=lambda p: installer if p.endswith('install-macos-worker.py') else native)
        fake_pwd = SimpleNamespace(getpwnam=lambda name: SimpleNamespace(pw_uid=1001, pw_gid=1001, pw_dir='/home/cg_sample'))
        def upgrade_files(work, release, live, lib, gid, binding, *rest):
            self.calls.append((live, lib))
            if install:
                self.install_into_sandbox(work, release, live, lib, binding)
        real_stat = Path.stat
        def stat(path, *a, **k):
            s = real_stat(path, *a, **k)
            if path != self.work:
                return s
            return os.stat_result((s.st_mode, s.st_ino, s.st_dev, s.st_nlink, 0, 0, *tuple(s)[6:]))
        entry = module['upgrade']
        with mock.patch.dict(entry.__globals__, runpy=fake_runpy, pwd=fake_pwd, upgrade_files=upgrade_files), \
                mock.patch('os.geteuid', return_value=0), \
                mock.patch('platform.system', return_value='Darwin' if os_name == 'darwin' else 'Linux'), \
                mock.patch.object(Path, 'cwd', return_value=self.work), \
                mock.patch.object(Path, 'stat', stat), \
                mock.patch('sys.stdout', io.StringIO()):
            entry(base64.b64encode(json.dumps(b).encode()).decode())

    def install_into_sandbox(self, work, release, live, lib, binding):
        # Replay the real file steps with the located absolute paths mapped into a sandbox.
        live, lib = (self.sandbox / p.relative_to('/') for p in (live, lib))
        for d in (live, lib):
            d.mkdir(parents=True)
        for n in names:
            (lib / n).write_text('old-' + n)
        def installer(flag):
            if flag == '--apply':
                (lib / names[0]).write_bytes((live / names[0]).read_bytes())
        owner = self.sandbox.stat()
        real = module['upgrade_files']
        with mock.patch.dict(real.__globals__, DEPLOY_OWNER=(owner.st_uid, owner.st_gid),
                             tool_directory=lambda lib, gid: (lib / 'agent-tools').mkdir(exist_ok=True),
                             migrate_bootstrap=lambda release, project: None), \
                mock.patch('os.chown'), mock.patch('os.fchown'):
            real(work, release, live, lib, 1001, binding, installed, installer, lambda _: True)

    def test_steamos_home_layout_uses_the_home_release(self):
        root = '/home/cardigan-workers/sample'
        self.run_layout(root, '/home/cardigan-release/deploy', install=True)
        live = Path('/home/cardigan-release/deploy')
        self.assertEqual(self.calls, [(live, Path(root) / 'libexec')])
        self.assertEqual(self.locked, ['/home/cardigan-release'])
        self.assertIn(live, self.protected)
        self.assertNotIn(Path('/opt/cardigan/deploy'), self.protected)
        # All three helpers in the located libexec match the release digests.
        lib = self.sandbox / 'home/cardigan-workers/sample/libexec'
        for n in names:
            self.assertEqual(digest(lib / n), self.manifest[n])
        self.assertEqual(digest(self.sandbox / 'home/cardigan-release/deploy' / names[2]), self.manifest[names[2]])

    def test_opt_layout_is_unchanged(self):
        for os_name in ('linux', 'darwin'):
            root = '/srv/cardigan-workers/sample' if os_name == 'linux' else '/Users/Shared/cardigan-workers/sample'
            with self.subTest(os_name):
                self.run_layout(root, '/opt/cardigan/deploy', os_name)
                self.assertEqual(self.calls, [(Path('/opt/cardigan/deploy'), Path(root) / 'libexec')])
                self.assertEqual(self.locked, ['/opt/cardigan'])

    def test_controller_and_machine_layout_must_agree(self):
        # Neither a stale controller value nor a relocated binding redirects the install.
        for root, deploy in (('/home/cardigan-workers/sample', '/opt/cardigan/deploy'),
                             ('/srv/cardigan-workers/sample', '/home/cardigan-release/deploy')):
            with self.subTest(root):
                with self.assertRaisesRegex(ValueError, 'worker_release_layout_changed'):
                    self.run_layout(root, deploy)
                self.assertEqual((self.calls, self.locked), ([], []))

    def test_release_location_mirrors_the_host_layout(self):
        release = module['release_deploy']
        self.assertEqual(release(False, '/home/cardigan-workers/p'), Path('/home/cardigan-release/deploy'))
        self.assertEqual(release(False, '/srv/cardigan-workers/p'), Path('/opt/cardigan/deploy'))
        self.assertEqual(release(True, '/home/cardigan-workers/p'), Path('/opt/cardigan/deploy'))
        self.assertEqual(release(False, '/home/other/p'), Path('/opt/cardigan/deploy'))


if __name__ == '__main__':
    unittest.main()
