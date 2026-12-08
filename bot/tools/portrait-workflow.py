"""NapAtri local pixel portrait / outline worker (no services or automatic downloads)."""
import argparse
import json
import math
import os
import re
import secrets
import warnings
from pathlib import Path

SCENES = {
    'plain': 'character portrait, soft natural light', 'beach': 'coast, sandy beach, waves, daylight',
    'sunset': 'warm sunset and soft backlight', 'window': 'beside a window, soft daylight',
    'room': 'quiet room, indoor light', 'garden': 'green garden, leaves, dappled light',
    'night': 'quiet night, moonlight', 'rain': 'rainy street, umbrella', 'snow': 'winter scenery, gentle snow',
    'closeup': 'close-up portrait, soft expression',
}
COMPONENTS = {
    'unet': ('diffusers', {'UNet2DConditionModel'}), 'vae': ('diffusers', {'AutoencoderKL'}),
    'text_encoder': ('transformers', {'CLIPTextModel'}), 'tokenizer': ('transformers', {'CLIPTokenizer', 'CLIPTokenizerFast'}),
    'safety_checker': ('stable_diffusion', {'StableDiffusionSafetyChecker'}),
    'feature_extractor': ('transformers', {'CLIPImageProcessor', 'CLIPFeatureExtractor'}),
    'scheduler': ('diffusers', {'PNDMScheduler', 'DDIMScheduler', 'EulerDiscreteScheduler', 'EulerAncestralDiscreteScheduler',
                              'DPMSolverMultistepScheduler', 'LMSDiscreteScheduler'}),
}

class SafetyRejected(Exception):
    pass


def small_json(file):
    if file.is_symlink() or not file.is_file() or file.stat().st_size > 65536:
        raise ValueError('invalid local configuration')
    return json.loads(file.read_text(encoding='utf-8'))


def check_index(config):
    if not isinstance(config, dict) or config.get('_class_name') != 'StableDiffusionPipeline':
        raise ValueError('not a supported Diffusers SD 1.x pipeline')
    for name, (library, types) in COMPONENTS.items():
        meta = config.get(name)
        if not isinstance(meta, list) or len(meta) != 2 or meta[0] != library or not isinstance(meta[1], str) or meta[1] not in types:
            if name in ('safety_checker', 'feature_extractor'):
                raise SafetyRejected('missing supported safety components')
            raise ValueError('unsupported pipeline component')
    for key, value in config.items():
        if not key.startswith('_') and key not in COMPONENTS and not (key == 'image_encoder' and value == [None, None]) and key != 'requires_safety_checker':
            raise ValueError('not a fixed pipeline')
    if config.get('requires_safety_checker', True) is not True:
        raise SafetyRejected('safety checker disabled by model directory')


def portrait(spec):
    from PIL import Image, ImageEnhance, ImageFilter
    base, lora = Path(spec['modelDir']), Path(spec['lora'])
    if not base.is_absolute() or not base.is_dir() or not lora.is_absolute() or not lora.is_file() or lora.suffix.lower() != '.safetensors':
        raise ValueError('missing local weights')
    check_index(small_json(base / 'model_index.json'))
    device, scene, character = spec['device'], spec['scene'], spec['character']
    if device not in ('cuda','cpu') or scene not in SCENES or not isinstance(character, str) or not 1 <= len(character) <= 160:
        raise ValueError('unsupported portrait settings')
    os.environ['HF_HUB_OFFLINE'] = '1'
    os.environ['TRANSFORMERS_OFFLINE'] = '1'
    import torch
    from diffusers import StableDiffusionPipeline
    if device == 'cuda' and not torch.cuda.is_available():
        raise RuntimeError('selected CUDA is unavailable')
    pipe = StableDiffusionPipeline.from_pretrained(str(base), local_files_only=True, use_safetensors=True,
                                                  torch_dtype=torch.float16 if device == 'cuda' else torch.float32)
    if pipe.safety_checker is None or pipe.feature_extractor is None:
        raise SafetyRejected('missing safety checker')
    pipe.load_lora_weights(str(lora.parent), weight_name=lora.name, adapter_name='local_portrait',
                           use_safetensors=True, local_files_only=True)
    pipe.set_adapters(['local_portrait'], adapter_weights=[0.65])
    pipe = pipe.to(device)
    pipe.enable_attention_slicing()
    w, h = (704, 704) if scene == 'closeup' else (640, 832)
    generator = torch.Generator(device=device).manual_seed(secrets.randbits(32))
    with torch.inference_mode():
        result = pipe(character + ', ' + SCENES[scene] + ', solo illustration', negative_prompt='watermark, illegible text, artifacts',
                      width=w, height=h, num_inference_steps=30, guidance_scale=7.5, generator=generator, output_type='pil')
    if getattr(result, 'nsfw_content_detected', None) != [False] or len(result.images) != 1:
        raise SafetyRejected('unsafe or unverifiable output')
    img = result.images[0].convert('RGB').resize((140, max(2, round(140*h/w))), Image.Resampling.BOX)
    img = img.filter(ImageFilter.UnsharpMask(radius=1, percent=125, threshold=2))
    img = ImageEnhance.Color(img).enhance(1.25).quantize(colors=28, dither=Image.Dither.NONE).convert('RGB')
    scale=max(1,round(960/max(img.size)))
    return img.resize((img.width*scale,img.height*scale),Image.Resampling.NEAREST)


def sketch(source):
    from PIL import Image, ImageChops, ImageFilter, ImageOps
    Image.MAX_IMAGE_PIXELS = 12_000_000
    with warnings.catch_warnings():
        warnings.simplefilter('error',Image.DecompressionBombWarning)
        with Image.open(source, formats=('PNG','JPEG','GIF','BMP','WEBP')) as img:
            if getattr(img,'n_frames',1) != 1 or img.width<8 or img.height<8 or img.width*img.height>12_000_000:
                raise ValueError('image geometry or animation not supported')
            gray=ImageOps.exif_transpose(img).convert('L')
    gray.thumbnail((1200,1200),Image.Resampling.LANCZOS)
    gray=gray.filter(ImageFilter.GaussianBlur(0.8))
    edge1=gray.filter(ImageFilter.Kernel((3,3),(-1,0,1,-2,0,2,-1,0,1),scale=4,offset=128))
    edge2=gray.filter(ImageFilter.Kernel((3,3),(-1,-2,-1,0,0,0,1,2,1),scale=4,offset=128))
    mid=Image.new('L',gray.size,128)
    edges=ImageChops.lighter(ImageChops.difference(edge1,mid),ImageChops.difference(edge2,mid))
    edges=ImageOps.expand(edges.crop((1,1,edges.width-1,edges.height-1)),border=1,fill=0)
    hist=edges.histogram();threshold=2; count=0
    for level,n in enumerate(hist):
        count+=n
        if count >= math.ceil(edges.width*edges.height*0.88):
            threshold=max(3,level);break
    return edges.point(lambda n: 0 if n>=threshold else 255).filter(ImageFilter.MinFilter(3)).convert('RGB')


def main():
    parser=argparse.ArgumentParser(description='Run a fixed local NapAtri drawing job.')
    parser.add_argument('--job',required=True)
    args=parser.parse_args()
    try:
        job=Path(args.job)
        if not job.is_absolute() or job.is_symlink() or not job.is_dir() or not re.fullmatch(r'draw-[a-f0-9]{32}',job.name):
            raise ValueError('invalid job directory')
        spec=small_json(job / 'request.json')
        if spec.get('kind') == 'portrait' and set(spec) == {'kind','modelDir','lora','character','device','scene'}:
            img=portrait(spec)
        elif spec == {'kind':'sketch'}:
            source=job / 'input.bin'
            if source.is_symlink() or not source.is_file() or not 0<source.stat().st_size<=8*1024*1024:
                raise ValueError('invalid staged input')
            img=sketch(source)
        else:
            raise ValueError('invalid mode')
        from PIL import Image
        if max(img.size)>1280 or min(img.size)<2 or all(low==high for low,high in img.getextrema()):
            raise ValueError('not a usable output image')
        clean=Image.frombytes('RGB',img.size,img.tobytes()) # Never preserve input metadata or embedded profiles.
        with (job / 'result.png').open('xb') as saved:
            clean.save(saved,format='PNG')
        return 0
    except SafetyRejected:
        return 43
    except Exception:
        return 42


if __name__ == '__main__':
    raise SystemExit(main())
