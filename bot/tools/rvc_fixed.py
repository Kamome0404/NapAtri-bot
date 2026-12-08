# -*- coding: utf-8 -*-
"""NapAtri's fixed-cut RVC bridge. Engines, Python, weights and separation models are operator-owned.

The original sequence is retained: decode, split vocals, optionally de-echo, cut at
voice/phrasing boundaries, convert each phrase, align/fade, clean and mix. All
intermediate files and results stay in the current installation's working path.
The bound engine scripts are trusted local software, not sandboxed code.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

# Windows embeddable Python may omit the script directory when _pth isolation is active.
sys.path.insert(0,str(Path(__file__).resolve().parent))
from rvc_workflow import assemble, measured_cuts, F0_METHODS, MAX_SECONDS, MAX_CLIPS, MAX_PHRASE

VERSION = 4
MAX_DURATION = MAX_SECONDS
CUT = re.compile(r"ref_cut/[0-9]{4}\.wav\Z")
VC_WORKER = Path(__file__).resolve().with_name('rvc_workflow.py')


class Cancelled(Exception):
    pass


def parse(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    for key in ('root', 'work', 'out', 'stop-file', 'ffmpeg', 'song', 'model', 'index', 'vad-model', 'tag'):
        ap.add_argument('--' + key, required=True)
    ap.add_argument('--separator-exe')
    ap.add_argument('--separator-models-dir')
    ap.add_argument('--separator-model')
    ap.add_argument('--deecho-model')
    ap.add_argument('--demucs-py')
    ap.add_argument('--demucs-repo')
    ap.add_argument('--pitch', type=int, choices=range(-24, 25), default=0)
    ap.add_argument('--method', choices=F0_METHODS, default='rmvpe')
    ap.add_argument('--index-rate', type=float, default=.65)
    ap.add_argument('--protect', type=float, default=.33)
    ap.add_argument('--vocal', type=float, default=.9)
    ap.add_argument('--inst', type=float, default=.95)
    ap.add_argument('--reuse', action='store_true')
    a = ap.parse_args(argv)
    if not re.fullmatch(r'[a-f0-9]{32}', a.tag):
        ap.error('invalid installation job tag')
    if not all(math.isfinite(x) and 0 <= x <= cap for x, cap in ((a.index_rate, 1), (a.protect, .5), (a.vocal, 2), (a.inst, 2))):
        ap.error('audio settings outside supported range')
    return a


def inside(root, child):
    return child != root and root in child.parents


def source_file(p):
    x = Path(p)
    if not x.is_absolute() or not x.is_file():
        raise ValueError('required external file is missing')
    return x.resolve(strict=True)


def source_dir(p):
    x = Path(p)
    if not x.is_absolute() or not x.is_dir():
        raise ValueError('required external directory is missing')
    return x.resolve(strict=True)


def writable_dir(path):
    path.mkdir(exist_ok=True)
    if not path.is_dir() or path.resolve(strict=True) != path:
        raise ValueError('unsafe installation workspace')
    return path


def owned_file(root, name, exists=False):
    path = root / name
    if not inside(root, path.resolve()) or path.resolve() != path or (exists and not path.is_file()):
        raise ValueError('unsafe installation media path')
    return path


def filehash(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


class Pipeline:
    def __init__(self, args):
        self.a = args
        self.root = source_dir(args.root)
        self.work = source_dir(args.work)
        if inside(self.root, self.work) or self.root == self.work:
            raise ValueError('the work directory must be separate from the external engine')
        job = owned_file(self.work, 'job-' + args.tag)
        self.job = source_dir(job)
        self.out = owned_file(self.job, 'result.mp3')
        self.stop = owned_file(self.job, 'cancel')
        if Path(args.out) != self.out or Path(args.stop_file) != self.stop:
            raise ValueError('job outputs must match the installation paths')
        self.ffmpeg, self.vad = source_file(args.ffmpeg), source_file(args.vad_model)
        if self.ffmpeg.name.lower() not in ('ffmpeg','ffmpeg.exe'):
            raise ValueError('upstream RVC invokes the fixed ffmpeg executable basename')
        self.model, self.index, self.song = source_file(args.model), source_file(args.index), source_file(args.song)
        if self.index.suffix.lower()!='.index' or str(self.index).replace('trained','added')!=str(self.index):
            raise ValueError('choose the added RVC index without trained in its path')
        self.sep = source_file(args.separator_exe) if args.separator_exe else None
        self.sep_dir = source_dir(args.separator_models_dir) if self.sep else None
        self.sep_model = self.config_model(args.separator_model) if self.sep else None
        self.deecho = self.config_model(args.deecho_model) if self.sep and args.deecho_model else None
        self.dem_py = source_file(args.demucs_py) if args.demucs_py else None
        self.dem_repo = source_dir(args.demucs_repo) if self.dem_py else None
        if not self.sep and not self.dem_py:
            raise ValueError('configure a local UVR separator or offline Demucs repository')
        self.env = dict(os.environ, PYTHONDONTWRITEBYTECODE='1', HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1',
                        PATH=str(self.ffmpeg.parent)+os.pathsep+os.environ.get('PATH',''),
                        TMP=str(self.job), TEMP=str(self.job), TORCH_HOME=str(self.job),
                        NUMBA_CACHE_DIR=str(self.job), MPLCONFIGDIR=str(self.job))
        self.cache = None

    def config_model(self, name):
        if not name or Path(name).name != name:
            raise ValueError('invalid separator model name')
        p = source_file(self.sep_dir / name)
        if not inside(self.sep_dir, p):
            raise ValueError('separator model outside bound directory')
        return p

    def check(self):
        if self.stop.is_file():
            raise Cancelled()

    def run(self, cmd, timeout=1800, env=None):
        self.check()
        with subprocess.Popen([str(x) for x in cmd], cwd=self.root, env=env or self.env,
                              stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as child:
            end = time.monotonic() + timeout
            try:
                while True:
                    self.check()
                    try:
                        return child.wait(timeout=min(.25, max(.001, end-time.monotonic())))
                    except subprocess.TimeoutExpired:
                        if time.monotonic() >= end:
                            raise TimeoutError('external stage exceeded its time budget')
            except BaseException:
                if child.poll() is None:
                    try:
                        child.terminate()
                        child.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        child.kill()
                    except ProcessLookupError:
                        pass
                raise

    def ff(self, *args):
        if self.run([self.ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file,pipe', '-y', *args]):
            raise RuntimeError('ffmpeg failed')

    def separate(self, wave, vocals, inst):
        if self.sep:
            print('[2/6] 分离人声（本机 UVR）', flush=True)
            out = writable_dir(self.job / 'uvr')
            code = self.run([self.sep,wave,'--model_filename',self.sep_model.name,'--model_file_dir',self.sep_dir,
                             '--output_dir',out,'--output_format','WAV','--log_level','error'],2400)
            tracks = sorted(out.glob('*.wav'))
            v = next((p for p in tracks if '(Vocals)' in p.name), None)
            i = next((p for p in tracks if '(Instrumental)' in p.name), None)
            if code == 0 and v and i:
                shutil.copyfile(owned_file(out,v.name,True),vocals)
                shutil.copyfile(owned_file(out,i.name,True),inst)
                if self.deecho:
                    print('[2.5/6] 人声去回音', flush=True)
                    out = writable_dir(self.job/'deecho')
                    code = self.run([self.sep,vocals,'--model_filename',self.deecho.name,'--model_file_dir',self.sep_dir,
                                     '--output_dir',out,'--output_format','WAV','--log_level','error'],1200)
                    clean = next((p for p in sorted(out.glob('*.wav')) if '(No Reverb)' in p.name),None)
                    if code == 0 and clean:
                        shutil.copyfile(owned_file(out,clean.name,True),vocals)
                return
        if self.dem_py:
            print('[2/6] 使用已安装 Demucs 本地模型', flush=True)
            out = writable_dir(self.job/'demucs')
            code = self.run([self.dem_py,'-B','-m','demucs','--two-stems=vocals','-n','htdemucs','--repo',self.dem_repo,'-o',out,wave],2400)
            if code == 0:
                shutil.copyfile(owned_file(out,'htdemucs/song/vocals.wav',True),vocals)
                shutil.copyfile(owned_file(out,'htdemucs/song/no_vocals.wav',True),inst)
                return
        raise RuntimeError('no local separation track available')

    def cached_cuts(self, path, source_hash, vocals, inst):
        if not self.a.reuse:
            return None
        try:
            if not path.is_file() or path.stat().st_size > 300_000 or not vocals.is_file() or not inst.is_file():
                return None
            with path.open(encoding='utf-8') as f:
                d = json.load(f)
            cuts = d['cuts']
            total = d['duration']
            if d['version'] != VERSION or d['source'] != source_hash or not 0 < total <= MAX_DURATION or not 0 < len(cuts) <= MAX_CLIPS:
                return None
            previous=0.
            for i,c in enumerate(cuts,1):
                if (c['file']!='ref_cut/%04d.wav'%i or not CUT.fullmatch(c['file']) or
                        not previous<=c['start']<c['end']<=total or not .20-1e-6<=c['end']-c['start']<=MAX_PHRASE+.001 or
                        not owned_file(self.cache,c['file'],True)):
                    return None
                previous=c['end']
            return d
        except (KeyError,TypeError,ValueError,OSError):
            return None

    def prepare_cuts(self, source_hash):
        import soundfile as sf
        configured_paths=(self.sep,self.sep_model,self.deecho,self.dem_py,self.dem_repo,self.vad,self.ffmpeg)
        identity=[(str(p),p.stat().st_size,p.stat().st_mtime_ns) for p in configured_paths if p is not None]
        digest = hashlib.sha256(repr((source_hash,identity,VERSION)).encode()).hexdigest()
        self.cache = writable_dir(writable_dir(self.work/'cut-cache')/digest)
        vocals = owned_file(self.cache,'vocals.wav')
        inst = owned_file(self.cache,'instrumental.wav')
        man = owned_file(self.cache,'manifest.json')
        cached = self.cached_cuts(man,source_hash,vocals,inst)
        if cached:
            print('[1/6] 复用本安装切点',flush=True)
            return cached,vocals,inst
        wave = owned_file(self.job,'song.wav')
        print('[1/6] 转为波形',flush=True)
        self.ff('-i',self.song,'-t',str(MAX_DURATION+1),'-ar','44100','-ac','2',wave)
        if not 0 < sf.info(wave).duration <= MAX_DURATION:
            raise ValueError('song duration exceeds 30 minutes or is empty')
        self.separate(wave,vocals,inst)
        self.check()
        print('[3/6] VAD 与低能量切句',flush=True)
        analysis=owned_file(self.job,'analysis-vocals.wav')
        self.ff('-i',vocals,'-t',str(MAX_DURATION+1),'-ar','16000','-ac','1','-c:a','pcm_s16le',analysis)
        chunks,total=measured_cuts(analysis,self.vad,self.check)
        if not 0<len(chunks)<=MAX_CLIPS:
            raise RuntimeError('no usable voiced phrases or too many cut points')
        writable_dir(self.cache/'ref_cut')
        cuts=[]
        for i,(start,end) in enumerate(chunks,1):
            name='ref_cut/%04d.wav'%i
            self.ff('-ss','%.6f'%start,'-t','%.6f'%(end-start),'-i',vocals,'-ar','44100','-ac','1','-c:a','pcm_s16le',owned_file(self.cache,name))
            cuts.append({'file':name,'start':float(start),'end':float(end)})
        result={'version':VERSION,'source':source_hash,'duration':float(total),'cuts':cuts}
        tmp=owned_file(self.cache,self.a.tag+'.json.part')
        with tmp.open('x',encoding='utf-8') as f:
            json.dump(result,f,ensure_ascii=False,allow_nan=False)
        tmp.replace(man)
        print('[4/6] 切点已保留在本安装',flush=True)
        return result,vocals,inst

    def convert(self, cuts):
        # A short-lived, owned subprocess loads the model once, verifies every VC result, then exits.
        request=owned_file(self.job,'vc-request.json')
        with request.open('x',encoding='utf-8') as f:
            json.dump({'engine':str(self.root),'cache':str(self.cache),'model':str(self.model),'index':str(self.index),
                       'clips':[c['file'] for c in cuts],'pitch':self.a.pitch,'method':self.a.method,
                       'indexRate':self.a.index_rate,'protect':self.a.protect},f,ensure_ascii=False,allow_nan=False)
        if self.run([sys.executable,'-E','-s','-B',VC_WORKER,'--vc-worker',request],timeout=7200):
            raise RuntimeError('RVC 2.3 worker returned no verified conversion')
        self.check()
        out=source_dir(owned_file(self.job,'converted'))
        return [owned_file(out,Path(c['file']).stem+'_rvc.wav',True) for c in cuts]

    def render(self):
        import soundfile as sf
        self.check()
        manifest,_,inst=self.prepare_cuts(filehash(self.song))
        cuts=manifest['cuts']
        print('[5/6] 官方 RVC 2.3 逐句转换',flush=True)
        converted=self.convert(cuts)
        print('[6/6] 包络对齐、淡化并混伴奏',flush=True)
        refs=[owned_file(self.cache,c['file'],True) for c in cuts]
        joined=assemble(refs,converted,cuts,manifest['duration'],self.check)
        self.check()
        combined=owned_file(self.job,'joined.wav')
        sf.write(combined,joined,44100,subtype='PCM_16')
        clean=owned_file(self.job,'clean.wav')
        self.ff('-i',combined,'-af',
                'highpass=f=100,equalizer=f=300:t=q:w=1.0:g=-2.5,equalizer=f=3000:t=q:w=1.0:g=2.5,'
                'equalizer=f=5000:t=q:w=1.1:g=1.5,equalizer=f=11000:t=h:w=0.7:g=2,deesser=i=0.3:m=0.3,'
                'dynaudnorm=f=400:g=5:p=0.9,acompressor=threshold=-18dB:ratio=2.5:attack=8:release=200,loudnorm=I=-14.5:TP=-1.5',
                '-ar','44100','-ac','2',clean)
        self.ff('-i',clean,'-i',inst,'-filter_complex',
                '[1:a]volume=%s[bg];[0:a]volume=%s[fg];[fg][bg]amix=inputs=2:duration=first,loudnorm=I=-14:TP=-1.5'
                %(self.a.inst,self.a.vocal),'-ar','44100','-b:a','192k',self.out)
        self.check()
        print('本安装的 MP3 已生成。',flush=True)


def main():
    for stream in (sys.stdout,sys.stderr):
        if hasattr(stream,'reconfigure'):
            stream.reconfigure(encoding='utf-8',errors='replace')
    try:
        Pipeline(parse()).render()
        return 0
    except Cancelled:
        print('本安装的转换已取消。',flush=True)
        return 130
    except Exception as exc:
        # Surface a result, not machine paths, source audio names, or model data.
        print('本机转换失败（%s）。'%type(exc).__name__,file=sys.stderr,flush=True)
        return 1


if __name__ == '__main__':
    sys.exit(main())
