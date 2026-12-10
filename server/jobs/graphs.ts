import type { GenerationRequest } from '../requests/workflows.js';
import type { PreparedReference } from '../library/media.js';
import { loraRoute } from '../../shared/workflows.js';
import { editAuxiliarySize, resolveDimensions } from '../../shared/resolution.js';
import { videoDetail, videoSteps } from '../../shared/video-settings.js';
import type { HardwareProfile } from '../core/hardware.js';
export type GraphLora = { filename: string; sha256: string; strength_model: number };
type Graph = Record<string, { class_type: string; inputs: Record<string, any> }>;
type Link = [string, number];
const node = (class_type: string, inputs: Graph[string]['inputs']) => ({ class_type, inputs });
const loadNodes = {
  image: ['LoadImage', 'image'],
  video: ['SeedLoadVideo', 'filename'],
  audio: ['LoadAudio', 'audio'],
} as const;
/** Nodes 1–3: the diffusion model, its text encoder and its VAE. */
const loaders = (unet_name: string, clip_name: string, type: string, vae_name: string): Graph => ({
  '1': node('UNETLoader', { unet_name, weight_dtype: 'default' }),
  '2': node('CLIPLoader', { clip_name, type, device: 'default' }),
  '3': node('VAELoader', { vae_name }),
});
/** Nodes 7–9: sample the conditioning from node 4, decode and save one image. */
function sampleImage(
  id: string,
  seed: string,
  steps: number,
  model: Link,
  negative: Link,
  latent_image: Link,
): Graph {
  return {
    '7': node('KSampler', {
      model,
      positive: ['4', 0],
      negative,
      latent_image,
      seed: Number(seed),
      steps,
      cfg: 1,
      sampler_name: 'euler',
      scheduler: 'simple',
      denoise: 1,
    }),
    '8': node('VAEDecode', { samples: ['7', 0], vae: ['3', 0] }),
    '9': node('SaveImage', { images: ['8', 0], filename_prefix: 'seed/' + id + '/image' }),
  };
}
function withLoras(graph: Graph, loras: GraphLora[], base: string) {
  let model: Link = [base, 0];
  loras.forEach(({ filename: lora_name, strength_model }, i) => {
    const key = String(30 + i);
    graph[key] = node('LoraLoaderModelOnly', { model, lora_name, strength_model });
    model = [key, 0];
  });
  return model;
}
export function graphFor(
  request: GenerationRequest,
  id: string,
  seed: string,
  loras: GraphLora[],
  references: PreparedReference[] = [],
  hardware?: HardwareProfile,
) {
  if (request.workflow === 'image-to-image') return editGraph(request, id, seed, references);
  if (request.workflow !== 'text-to-image')
    return videoGraph(request, id, seed, loras, references, hardware);
  const { size, aspect } = request.output;
  const { width, height } = resolveDimensions(request.workflow, size, aspect);
  const graph: Graph = {
    ...loaders(
      'krea2_turbo_int8_convrot.safetensors',
      'qwen3vl_4b_fp8_scaled.safetensors',
      'krea2',
      'qwen_image_vae.safetensors',
    ),
    '4': node('CLIPTextEncode', { clip: ['2', 0], text: request.prompt }),
    '5': node('ConditioningZeroOut', { conditioning: ['4', 0] }),
    '6': node('EmptyLatentImage', { width, height, batch_size: 1 }),
    ...sampleImage(id, seed, 8, ['1', 0], ['5', 0], ['6', 0]),
  };
  graph['7']!.inputs.model = withLoras(graph, loras, '1');
  return graph;
}

function editGraph(
  request: GenerationRequest,
  id: string,
  seed: string,
  refs: PreparedReference[],
) {
  if (!refs.length || refs[0]?.role !== 'source')
    throw Error('A prepared source image is required.');
  const graph: Graph = {
    ...loaders(
      'qwen_image_2.1_int8_convrot.safetensors',
      'qwen3vl_8b_int8_convrot.safetensors',
      'qwen_image',
      'qwen_image_2.1_vae_bf16.safetensors',
    ),
    '4': node('TextEncodeQwenImage21', {
      clip: ['2', 0],
      vae: ['3', 0],
      prompt: request.prompt,
      negative_prompt: '',
      resolution: 0,
    }),
    '6': node('QwenImage21Cache', { model: ['1', 0], device: 'auto', dtype: 'default' }),
    ...sampleImage(id, seed, 25, ['6', 0], ['4', 1], ['4', 2]),
  };
  refs.forEach((r, index) => {
    const key = String(100 + index);
    graph[key] = node('SeedLoadEditImage', {
      image: 'seed/' + id + '/' + r.filename,
      size: index === 0 ? request.output.size : editAuxiliarySize,
    });
    graph['4']!.inputs['images.image_' + (index + 1)] = [key, 0];
  });
  return graph;
}

function videoGraph(
  request: GenerationRequest,
  id: string,
  seed: string,
  loras: GraphLora[],
  refs: PreparedReference[] = [],
  hardware?: HardwareProfile,
) {
  if (!hardware) throw Error('Video needs a hardware profile.');
  const route = loraRoute(request);
  const { size, aspect } = request.output,
    seconds = request.output.duration_seconds!;
  const { width, height } = resolveDimensions(request.workflow, size, aspect);
  const { models } = hardware,
    steps = videoSteps(request);
  const graph: Graph = {
    ...loaders(
      models.video.replace('{route}', route),
      models.text_encoder,
      'minimax',
      models.video_vae,
    ),
    '4': node('VAELoader', { vae_name: models.audio_vae }),
    '6': node(route === 'ref' ? 'MiniMaxH3ReferenceToVideo' : 'MiniMaxH3ImageToVideo', {
      clip: ['2', 0],
      vae: ['3', 0],
      prompt: request.prompt,
      width,
      height,
      length: 17 * Math.ceil((seconds * 24 - 5) / 17) + 5,
      ...(route === 'ref' ? { audio_vae: ['4', 0], ref_image_size: 'match' } : {}),
    }),
    '7': node('BasicGuider', { model: ['1', 0], conditioning: ['6', 0] }),
    '8': node('RandomNoise', { noise_seed: Number(seed) }),
    '9': node('KSamplerSelect', { sampler_name: 'res_multistep' }),
    '10': node('BasicScheduler', { model: ['1', 0], scheduler: 'simple', steps, denoise: 1 }),
    '11': node('SamplerCustomAdvanced', {
      noise: ['8', 0],
      guider: ['7', 0],
      sampler: ['9', 0],
      sigmas: ['10', 0],
      latent_image: ['6', 1],
    }),
    '12': node('VAEDecode', { samples: ['11', 0], vae: ['3', 0] }),
    '13': node('VAEDecodeAudio', { samples: ['11', 0], vae: ['4', 0] }),
    '14': node('SeedVideoSave', {
      images: ['12', 0],
      audio: ['13', 0],
      seconds,
      filename_prefix: 'seed/' + id + '/video',
      audio_mode: request.audio?.output ?? 'generated',
      export_version: 'native-v1',
    }),
  };
  let sampled = withLoras(graph, loras, '1');
  // Full is Comfy's template with default attention. Fast adds Kitchen and Sol.
  if (videoDetail(request) === 'standard') {
    const { tau, ...attention } = hardware.attention;
    graph['17'] = node('ModelAttentionBackend', {
      model: sampled,
      attention: 'comfy kitchen attention',
    });
    // DynamicCombo inputs use the flat API form, not its normalized Python dictionary.
    graph['19'] = node('BlockSparseAttention', {
      model: ['17', 0],
      selection: 'sol-attn',
      'selection.tau': tau,
      ...attention,
      verbose: false,
    });
    sampled = ['19', 0];
  }
  graph['7']!.inputs.model = graph['10']!.inputs.model = sampled;
  const used = { image: 0, video: 0, audio: 0 };
  let next = 40,
    positive: Link = ['6', 0];
  const conditioning = graph['6']!.inputs;
  for (const ref of refs) {
    const key = String(next++),
      [type, input] = loadNodes[ref.kind];
    graph[key] = node(type, { [input]: 'seed/' + id + '/' + ref.filename });
    if (ref.role === 'first_frame' || ref.role === 'last_frame') {
      if (route === 'fl') {
        conditioning[ref.role] = [key, 0];
        continue;
      }
      const guide = String(next++);
      graph[guide] = node('MiniMaxH3AddGuide', {
        positive,
        latent: ['6', 1],
        vae: ['3', 0],
        audio_vae: ['4', 0],
        image: [key, 0],
        frame_idx: ref.role === 'first_frame' ? 0 : -1,
      });
      positive = [guide, 0];
    } else if (ref.kind === 'image')
      conditioning['ref_images.ref_image_' + used.image++] = [key, 0];
    else if (ref.kind === 'video') {
      const video = used.video++;
      conditioning['ref_videos.ref_video_' + video] = [key, 0];
      if (ref.audio_filename) {
        const a = String(next++);
        graph[a] = node('LoadAudio', { audio: 'seed/' + id + '/' + ref.audio_filename });
        conditioning['ref_video_audios.ref_video_audio_' + video] = [a, 0];
      }
    } else conditioning['ref_audios.ref_audio_' + used.audio++] = [key, 0];
  }
  graph['7']!.inputs.conditioning = positive;
  return graph;
}
