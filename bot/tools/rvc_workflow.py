# -*- coding: utf-8 -*-
"""NapAtri's original phrasing/alignment adapter for the external MIT RVC 2.3.260718 API.

No upstream or project-local engine source, model, or fallback audio is embedded.
Upstream reference (not imported from the internet): 8f2fdbf483955f924b4c87ab34919170d0b704ed,
infer/vc/modules.py:49,164–247. The worker is launched once per job, never as a server.
"""
import inspect
import json
import math
import os
from pathlib import Path
import re
import sys

VC_PARAMETERS = ('sid','input_audio_path','f0_up_key','f0_method','file_index',
                 'index_rate','resample_sr','rms_mix_rate','protect')
ENGINE_FILES = ('configs/config.py','infer/vc/modules.py','infer/hubert.py',
                'assets/hubert_base/config.json','assets/hubert_base/preprocessor_config.json')
HUBERT_MODELS = ('assets/hubert_base/model.safetensors','assets/hubert_base/pytorch_model.bin')
F0_METHODS = ('rmvpe','pm')
OUTPUT_RATE = 44_100
VAD_RATE = 16_000
VAD_HOP = 512
MAX_SECONDS = 1800
MAX_CLIPS = 500
MAX_PHRASE = 14.0


def plan_phrase_cuts(energy, score, total):
    """Silero + energy gate; preserve long rests and prefer a quiet split inside active audio."""
    import numpy as np
    rms,prob = np.asarray(energy,dtype=float),np.asarray(score,dtype=float)
    hop = VAD_HOP / VAD_RATE
    if (not 0 < total <= MAX_SECONDS or rms.ndim!=1 or rms.shape!=prob.shape or
            rms.size!=math.ceil(total/hop-1e-8) or not np.isfinite(rms).all() or not np.isfinite(prob).all()):
        raise ValueError('bad_vad_bounds')
    floor=max(.002, float(np.quantile(rms,.85))*.12)
    voiced=np.flatnonzero((prob >= .40) & (rms >= floor))
    # Singing is sometimes underscored by a speech VAD; require sustained energy, not digital silence.
    if voiced.size==0:
        voiced=np.flatnonzero(rms >= max(.018, floor*3))
        min_voiced=8
    else:
        min_voiced=3
    if voiced.size==0:
        return []
    islands=np.split(voiced, np.flatnonzero(np.diff(voiced)*hop>.70)+1)
    result=[]
    for active in islands:
        if len(active)<min_voiced:
            continue
        lo=max(0,int(active[0])-4)
        hi=min(rms.size,int(active[-1])+6)
        while (hi-lo)*hop>MAX_PHRASE:
            first=lo+math.ceil(7.0/hop)
            last=min(lo+math.floor(MAX_PHRASE/hop),hi-math.ceil(1.1/hop))
            positions=np.arange(first,last+1)
            costs=(prob[positions]+prob[positions-1]) + .20*(rms[positions]+rms[positions-1])/max(floor,.005)
            costs+=.15*abs((positions-lo)*hop-10.0)
            cut=int(positions[int(np.argmin(costs))])
            result.append((lo*hop,cut*hop));lo=cut
        end=min(total,hi*hop)
        if end-lo*hop>=.20:
            result.append((lo*hop,end))
        if len(result)>MAX_CLIPS:
            raise ValueError('too_many_voiced_phrases')
    return result


def measured_cuts(path, vad_model, check):
    import numpy as np
    import soundfile as sf
    import torch
    with sf.SoundFile(path) as wave:
        if wave.samplerate!=VAD_RATE or wave.channels!=1 or not 0<wave.frames<=MAX_SECONDS*VAD_RATE:
            raise ValueError('bad_voice_analysis_wave')
        audio=wave.read(dtype='float32')
    model=torch.jit.load(str(vad_model),map_location='cpu')
    model.eval()
    reset=getattr(model,'reset_states',None)
    if callable(reset):
        reset()
    rms,score=[],[]
    with torch.no_grad():
        for i in range(0,len(audio),VAD_HOP):
            if i % (32*VAD_HOP)==0:
                check()
            frame=audio[i:i+VAD_HOP]
            if len(frame)!=VAD_HOP:
                frame=np.pad(frame,(0,VAD_HOP-len(frame)))
            rms.append(float(np.sqrt(np.mean(frame*frame))))
            score.append(float(model(torch.from_numpy(frame).reshape(1,-1),VAD_RATE).reshape(-1)[0].item()))
    total=len(audio)/VAD_RATE
    return plan_phrase_cuts(rms,score,total),total


def _envelope(audio, hop):
    import numpy as np
    usable=len(audio)//hop*hop
    return np.sqrt(np.mean(audio[:usable].reshape(-1,hop)**2,axis=1))


def _lag(source, rendered, rate):
    """Bounded 120 ms envelope correlation, with no correction when the evidence is weak."""
    import numpy as np
    hop=rate//100
    a,b=_envelope(source,hop),_envelope(rendered,hop)
    best,best_shift=.30,0
    for shift in sorted(range(-12,13),key=abs):
        sa,sb=max(0,shift),max(0,-shift)
        n=min(len(a)-sa,len(b)-sb)
        if n<12:
            continue
        x,y=a[sa:sa+n],b[sb:sb+n]
        x,y=x-x.mean(),y-y.mean()
        scale=float(np.linalg.norm(x)*np.linalg.norm(y))
        if scale>1e-6:
            strength=float(np.dot(x,y))/scale-.004*abs(shift)
            if strength>best:
                best,best_shift=strength,shift
    return best_shift*hop


def _wav(path, rate, maximum):
    import numpy as np
    import soundfile as sf
    with sf.SoundFile(path) as f:
        if f.samplerate!=rate or f.channels!=1 or not 0<f.frames<=int(maximum*rate):
            raise ValueError('bad_phrase_wave_geometry')
        y=f.read(dtype='float32')
    if not np.isfinite(y).all():
        raise ValueError('nonfinite_phrase_wave')
    return y


def assemble(refs, converted, cuts, total, check):
    """Original vowels provide timing controls only; none of their samples enter the output track."""
    import numpy as np
    if len(refs)!=len(converted) or len(refs)!=len(cuts) or not refs or not 0<total<=MAX_SECONDS:
        raise ValueError('bad_alignment_inputs')
    track=np.zeros(round(total*OUTPUT_RATE),dtype=np.float32)
    for ref,changed,cut in zip(refs,converted,cuts):
        check()
        start,end=round(cut['start']*OUTPUT_RATE),round(cut['end']*OUTPUT_RATE)
        left=_wav(ref,OUTPUT_RATE,MAX_PHRASE+.05)
        right=_wav(changed,OUTPUT_RATE,MAX_PHRASE*1.25+.20)
        shift=_lag(left,right,OUTPUT_RATE)
        at=max(start,start+shift); offset=max(0,-shift)
        count=min(len(right)-offset,end-at,len(track)-at)
        if count<.10*OUTPUT_RATE:
            raise ValueError('converted_phrase_too_short')
        out=right[offset:offset+count].copy()
        # Keep the converted timbre and dynamics, limiting only conspicuous phrase-to-phrase gain.
        level=float(np.sqrt(np.mean(out*out)))
        gain=min(1.6,max(.60,.12/max(.025,level)))
        fade=min(round(.10*OUTPUT_RATE),len(out)//4)
        if fade:
            ramp=np.linspace(0.,1.,fade,dtype=np.float32)
            out[:fade]*=ramp;out[-fade:]*=ramp[::-1]
        track[at:at+count]+=out*gain
    return np.clip(track,-1.,1.)


def at(root,name,require=True):
    path=root / name
    if path.resolve()!=path or root not in path.parents or (require and not path.is_file()):
        raise ValueError('missing_or_escaped_engine_or_job_file')
    return path


def _accepts_upstream_api(vc):
    return (tuple(inspect.signature(vc.vc_single).parameters)==VC_PARAMETERS and
            tuple(inspect.signature(vc.get_vc).parameters)[:1]==('sid',))


def _load_upstream(root, model, index, method):
    for name in ENGINE_FILES:
        at(root,name)
    if not any(at(root,name,False).is_file() for name in HUBERT_MODELS):
        raise ValueError('hubert_weights_missing')
    if method=='rmvpe':
        at(root,'assets/rmvpe/rmvpe.pt')
    if Path.cwd().resolve()!=root:
        raise ValueError('rvc_worker_wrong_directory')
    sys.path.insert(0,str(root))
    os.environ.update(weight_root=str(model.parent),index_root=str(index.parent),outside_index_root=str(index.parent),
                      rmvpe_root=str(root/'assets'/'rmvpe'),HF_HUB_OFFLINE='1',TRANSFORMERS_OFFLINE='1')
    from configs.config import Config
    from infer.vc import modules
    if Path(modules.__file__).resolve()!=at(root,'infer/vc/modules.py'):
        raise ValueError('upstream_module_not_from_selected_root')
    original=sys.argv
    try:
        # Config belongs to the WebUI too; it must not parse this worker's arguments.
        sys.argv=sys.argv[:1]; config=Config()
    finally:
        sys.argv=original
    vc=modules.VC(config)
    if not _accepts_upstream_api(vc):
        raise ValueError('not_RVC_2_3_260718_VC_API')
    vc.get_vc(model.name)
    if vc.net_g is None or vc.pipeline is None or getattr(vc,'n_spk',None)==0:
        raise ValueError('voice_model_not_loaded')
    return vc,modules.inference_status('单次推理','成功')


def confirmed_wave(response, success, original):
    """Only the documented success AND its finite actual array can provide a replacement clip."""
    import numpy as np
    if not isinstance(response,tuple) or len(response)!=2:
        raise ValueError('VC_without_confirmed_result')
    status,item=response
    if not isinstance(status,str) or status.splitlines()[:2]!=success.splitlines()[:2] or not isinstance(item,tuple) or len(item)!=2:
        raise ValueError('VC_without_confirmed_result')
    rate,raw=item
    if rate!=OUTPUT_RATE or not isinstance(raw,np.ndarray) or raw.ndim!=1 or not .65*len(original)<=raw.size<=1.25*len(original)+OUTPUT_RATE*.08:
        raise ValueError('VC_wrong_wave_geometry')
    if raw.dtype==np.int16:
        samples=raw.astype(np.float32)/32768.
    elif raw.dtype.kind=='f':
        samples=raw.astype(np.float32)
    else:
        raise ValueError('VC_wrong_wave_dtype')
    if not np.isfinite(samples).all() or float(np.max(abs(samples)))<=1e-5 or float(np.max(abs(samples)))>1.1:
        raise ValueError('VC_invalid_wave_amplitude')
    # Also reject the raw same-rate input or its int16 quantization instead of treating it as a cover.
    if samples.size==len(original) and np.allclose(samples,original,rtol=0,atol=1/32768):
        raise ValueError('VC_returned_unconverted_input')
    return np.clip(samples,-1.,1.)


def run_worker(capsule, loader=_load_upstream):
    import soundfile as sf
    capsule=Path(capsule).resolve(strict=True)
    job=capsule.parent
    if capsule.name!='vc-request.json' or not re.fullmatch(r'job-[0-9a-f]{32}',job.name) or capsule.stat().st_size>200_000:
        raise ValueError('invalid_VC_job_capsule')
    with capsule.open(encoding='utf-8') as f:
        request=json.load(f)
    root,cache,model,index=(Path(request[k]).resolve(strict=True) for k in ('engine','cache','model','index'))
    if (cache.parent!=job.parent/'cut-cache' or not re.fullmatch(r'[0-9a-f]{64}',cache.name) or
            not model.is_file() or model.suffix.lower()!='.pth' or not index.is_file() or index.suffix.lower()!='.index' or
            str(index).replace('trained','added')!=str(index)):
        raise ValueError('VC_paths_or_index_invalid')
    method,pitch,index_rate,protect=(request[k] for k in ('method','pitch','indexRate','protect'))
    if (method not in F0_METHODS or type(pitch) is not int or not -24<=pitch<=24 or not 0<=index_rate<=1 or not 0<=protect<=.5):
        raise ValueError('invalid_VC_parameters')
    names=request['clips']
    if not names or len(names)>MAX_CLIPS or names!=['ref_cut/%04d.wav'%i for i in range(1,len(names)+1)]:
        raise ValueError('invalid_VC_clip_list')
    dest=at(job,'converted',False)
    dest.mkdir(exist_ok=False)
    stop=at(job,'cancel',False)
    if stop.is_file():
        raise InterruptedError('job_cancelled')
    vc,success=loader(root,model,index,method)
    for name in names:
        if stop.is_file():
            raise InterruptedError('job_cancelled')
        path=at(cache,name)
        original=_wav(path,OUTPUT_RATE,MAX_PHRASE+.05)
        result=vc.vc_single(0,str(path),pitch,method,str(index),index_rate,OUTPUT_RATE,.85,protect)
        samples=confirmed_wave(result,success,original)
        if stop.is_file():
            raise InterruptedError('job_cancelled')
        out=at(dest,path.stem+'_rvc.wav',False)
        if out.exists():
            raise ValueError('unexpected_existing_converted_wave')
        sf.write(out,samples,OUTPUT_RATE,subtype='PCM_16')


if __name__=='__main__':
    try:
        if len(sys.argv)!=3 or sys.argv[1]!='--vc-worker':
            raise ValueError('expected_owned_VC_worker_invocation')
        run_worker(sys.argv[2])
    except InterruptedError:
        sys.exit(130)
    except Exception:
        # The parent reports failure; do not send upstream messages or paths to the operator UI.
        sys.exit(1)
