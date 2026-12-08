# SPDX-License-Identifier: AGPL-3.0-or-later
"""Install/start the optional pinned host without changing global Python."""
import importlib.metadata
import msvcrt
import os
import subprocess
import sys
import tempfile
import venv
from pathlib import Path

VERSION = '4.30.3'


def short_temp():
    """Keep pip's isolated build tree well below MAX_PATH.

    aiocqhttp/jieba are source builds. With a deep package folder, pip's
    build-env under bot/data/... can exceed 260 characters and fail with
    WinError 206 even though the package itself is fine.
    """
    candidates = []
    override = (os.environ.get('NAPTRI_PIP_TEMP') or '').strip()
    if override:
        candidates.append(Path(override))
    drive = os.environ.get('SystemDrive') or 'C:'
    candidates.append(Path(drive + r'\NapAtriTemp'))
    local = os.environ.get('LOCALAPPDATA')
    if local:
        candidates.append(Path(local) / 'NapAtriTemp')
    for candidate in candidates:
        try:
            candidate.mkdir(parents=True, exist_ok=True)
            return candidate
        except OSError:
            continue
    return Path(tempfile.gettempdir())


def main():
    here = Path(__file__).resolve().parent
    resume = '--resume' in sys.argv[1:]
    root = here.parents[1] / 'bot' / 'data' / 'astrbot-compat'
    if sys.version_info[:2] != (3, 12):
        raise SystemExit('NapAtri plugin component requires Windows Python 3.12 x64.')
    if root.is_symlink() or root.is_junction():
        raise SystemExit('Refusing a linked component data directory.')
    if len(str(root)) > 80:
        raise SystemExit(
            'NapAtri 安装路径过长（%d 字符）。AstrBot 的部分依赖会超过 Windows 260 字符限制；'
            '请把整个 NapAtri 文件夹移到短路径，例如 C:\\NapAtri，再点一次启动。' % len(str(root))
        )
    root.mkdir(parents=True, exist_ok=True)
    pip_temp = short_temp()
    os.environ.update(TMP=str(pip_temp), TEMP=str(pip_temp), TMPDIR=str(pip_temp), PIP_DISABLE_PIP_VERSION_CHECK='1', PIP_NO_CACHE_DIR='1')
    python = root / 'python' / 'Scripts' / 'python.exe'
    with (root / 'bootstrap.lock').open('a+b') as lease:
        lease.seek(0)
        try:
            # Windows retries this byte lock while an earlier host flushes its shutdown.
            msvcrt.locking(lease.fileno(), msvcrt.LK_LOCK, 1)
        except OSError:
            raise SystemExit('This component is already starting or running.') from None
        # Default to a domestic mirror; operators can override without editing code.
        index_url = (os.environ.get('NAPTRI_PIP_INDEX_URL') or 'https://pypi.tuna.tsinghua.edu.cn/simple').strip()
        if not index_url.startswith(('https://', 'http://')):
            raise SystemExit('NAPTRI_PIP_INDEX_URL must be an http(s) URL.')
        if not python.is_file():
            if resume:
                raise SystemExit('The existing Python environment is missing; automatic resume never installs packages.')
            venv.EnvBuilder(with_pip=True).create(root / 'python')
        check = 'import importlib.metadata as m; assert m.version("astrbot") == "%s"' % VERSION
        if subprocess.run([str(python), '-I', '-c', check], capture_output=True).returncode:
            if resume:
                raise SystemExit('The existing host version could not be verified; automatic resume never installs packages.')
            subprocess.run([str(python), '-I', '-m', 'pip', '--isolated', 'install', '--no-cache-dir', '--disable-pip-version-check',
                            '--prefer-binary', '--index-url', index_url, '--constraint', str(here/'windows-python312.lock.txt'),
                            'astrbot==' + VERSION], check=True, cwd=root)
            subprocess.run([str(python), '-I', '-m', 'pip', '--isolated', 'check'], check=True, cwd=root)
        return subprocess.call([str(python), '-I', '-X', 'utf8', str(here / 'host.py')], cwd=root)


if __name__ == '__main__':
    raise SystemExit(main())
