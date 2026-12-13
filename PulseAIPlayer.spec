# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_submodules, collect_all

datas = [('frontend', 'frontend'), ('pulse.ico', '.')]
binaries = []
hiddenimports = [
    'rapidfuzz',
    'socksio',
    'socks',
    'lyricsgenius',
    'cryptography',
    'pystray',
    'pynput',
    'pycaw',
    'comtypes',
    'pypresence',
    'segno',
]
hiddenimports += collect_submodules('uvicorn')
hiddenimports += collect_submodules('yt_dlp')
hiddenimports += collect_submodules('syncedlyrics')
hiddenimports += collect_submodules('pystray')
hiddenimports += collect_submodules('pynput')

for pkg in ('webview', 'clr_loader', 'pythonnet'):
    tmp_ret = collect_all(pkg)
    datas += tmp_ret[0]
    binaries += tmp_ret[1]
    hiddenimports += tmp_ret[2]

a = Analysis(
    ['main.py'],
    pathex=[],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['torch', 'torchaudio', 'torchvision', 'faster_whisper', 'ctranslate2', 'onnxruntime', 'stable_whisper', 'scipy', 'matplotlib', 'tkinter'],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='PulseAIPlayer',
    icon='pulse.ico',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
