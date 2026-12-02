import { PARAM_HINTS } from '../params/hints';

/**
 * Tooltip text for node types, their sockets and settings. Parameter inputs
 * of output nodes use PARAM_HINTS instead.
 */

const NODE_HINTS: Record<string, string> = {
  time: 'Seconds since the page loaded (live) or since frame 0 (offline render; negative during pre-roll).',
  audio: 'Live analysis of the current audio input (microphone, system/tab audio or a file). All outputs are 0..1. In offline renders it follows the audio file when "Sync to audio file" is on.',
  param: 'Reads the base (slider) value of any parameter, so you can build on it: e.g. slider × LFO.',
  value: 'A constant number.',
  lfo: 'Low-frequency oscillator: a repeating wave between Min and Max. Use it for slow breathing, pulsing or cycling.',
  noise: 'Smooth random wandering between Min and Max. Organic, never-repeating variation.',
  envelope: 'Each time Trigger rises above Threshold, outputs a quick rise (Attack) and fall (Decay) from 0 to 1. Great with Audio → Beat.',
  math: 'Applies a math operation to its inputs.',
  maprange: 'Remaps a value from one range to another, e.g. audio 0..1 → curl strength 0.2..3. Optionally clamped and eased.',
  mix: 'Blends between A and B: Factor 0 gives A, 1 gives B.',
  clamp: 'Keeps a value between Min and Max.',
  smooth: 'Smooths a signal over time: separate times for rising and falling. Tames jittery audio.',
  hsv: 'Builds a color from hue, saturation and value. Hue wraps every 1.0, so feeding Time or an LFO cycles colors.',
  rgb: 'Builds a color from red, green and blue.',
  mixcolor: 'Blends between two colors.',
  set: 'Drives one parameter. Unconnected, the field edits the slider directly; connected, the graph controls it.',
  render: 'Offline render settings and the render button. Writes image frames (and optionally a Blender cache) to a folder.',
};

const FOLDER_HINT = (folder: string) =>
  `Every "${folder}" parameter. Unconnected fields are the sliders themselves; connect a socket to drive that parameter. Fields without a socket cannot be driven (they respawn or resize buffers).`;

const SOCKET_HINTS: Record<string, string> = {
  'time.seconds': 'Elapsed time in seconds.',
  'audio.level': 'Overall loudness.',
  'audio.bass': 'Low frequencies, 30–150 Hz (kick, bass).',
  'audio.mid': 'Middle frequencies, 150 Hz–2 kHz (voice, most instruments).',
  'audio.treble': 'High frequencies, 2–12 kHz (hi-hats, air).',
  'audio.beat': 'Jumps to 1 on each detected beat, then decays (see Beat decay).',
  'param.value': 'The slider value of the chosen parameter (not modulated).',
  'param.param': 'Which parameter to read.',
  'value.value': 'The constant.',
  'lfo.shape': 'Wave shape: Sine (smooth), Triangle (linear up/down), Saw (ramp up, drop), Square (on/off), Random steps (new random value each cycle), Smooth random.',
  'lfo.seed': 'Changes the random sequence of the random shapes.',
  'lfo.rate': 'Cycles per second. 0.1 = one cycle every 10 s.',
  'lfo.phase': 'Offset into the cycle (0..1 = a full cycle). Use different phases to desynchronise copies.',
  'lfo.min': 'Output at the bottom of the wave.',
  'lfo.max': 'Output at the top of the wave.',
  'lfo.value': 'Current wave value, between Min and Max.',
  'noise.seed': 'Changes the random pattern.',
  'noise.speed': 'How fast the noise wanders.',
  'noise.min': 'Lowest output.',
  'noise.max': 'Highest output.',
  'noise.value': 'Current noise value, between Min and Max.',
  'envelope.trigger': 'Signal watched for rising edges (e.g. Audio → Beat).',
  'envelope.threshold': 'Trigger level: the envelope fires when the signal crosses it upward.',
  'envelope.attack': 'Seconds to rise from 0 to 1.',
  'envelope.decay': 'Seconds to fall back from 1 to 0.',
  'envelope.value': 'Envelope output, 0..1.',
  'envelope.count': 'Number of triggers so far: feed it to Math (Modulo, Snap) to step through things.',
  'math.op': 'The operation. Unary ones (Absolute, Sine, Cosine, Fract, One minus) use only the first input.',
  'math.clamp': 'Clamp the result to 0..1.',
  'math.a': 'First operand.',
  'math.b': 'Second operand.',
  'math.value': 'Result.',
  'maprange.interp': 'Curve between the ranges: Linear, Smooth (ease in and out), Ease in, Ease out.',
  'maprange.clamp': 'Keep the result inside To min..To max.',
  'maprange.value': 'Value to remap / the remapped result.',
  'maprange.fromMin': 'Input value that maps to To min.',
  'maprange.fromMax': 'Input value that maps to To max.',
  'maprange.toMin': 'Output when the input is at From min.',
  'maprange.toMax': 'Output when the input is at From max.',
  'mix.factor': '0 = A, 1 = B, in between blends.',
  'mix.a': 'Value at factor 0.',
  'mix.b': 'Value at factor 1.',
  'mix.value': 'Blended value.',
  'clamp.value': 'Value to limit.',
  'clamp.min': 'Lower limit.',
  'clamp.max': 'Upper limit.',
  'smooth.value': 'Signal to smooth / the smoothed signal.',
  'smooth.attack': 'Seconds to follow a rising input. Small = snappy.',
  'smooth.release': 'Seconds to follow a falling input. Large = long tails.',
  'hsv.h': 'Hue, 0..1 around the color wheel (wraps).',
  'hsv.s': 'Saturation: 0 = grey, 1 = pure color.',
  'hsv.v': 'Brightness.',
  'hsv.color': 'Resulting color.',
  'rgb.r': 'Red.',
  'rgb.g': 'Green.',
  'rgb.b': 'Blue.',
  'rgb.color': 'Resulting color.',
  'mixcolor.factor': '0 = A, 1 = B.',
  'mixcolor.a': 'Color at factor 0.',
  'mixcolor.b': 'Color at factor 1.',
  'mixcolor.color': 'Blended color.',
  'set.param': 'Which parameter this node drives.',
};

export function nodeHint(type: string, folderTitle?: string): string {
  if (type.startsWith('out:')) return FOLDER_HINT(folderTitle ?? type.slice(4));
  return NODE_HINTS[type] ?? '';
}

/** Hint for a socket or setting; parameter sockets get the parameter's hint. */
export function socketHint(type: string, key: string, param?: string): string {
  if (param) return PARAM_HINTS[param] ?? '';
  return SOCKET_HINTS[`${type}.${key}`] ?? '';
}
