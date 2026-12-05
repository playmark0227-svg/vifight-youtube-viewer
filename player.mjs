import { FFmpeg } from './vendor/ffmpeg/index.js';

const width = 480;
const height = 270;
const fps = 20;
const bytesPerFrame = width * height * 4;
const secondsPerChunk = 3;
const sampleRate = 48_000;
const fileLimit = 200 * 1024 * 1024;
const coreDirectory = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/';
const videoFilter = [
  `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
  `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
  'setsar=1',
  `fps=${fps}`,
].join(',');

const fileInput = document.getElementById('file');
const sample = document.getElementById('sample');
const urlForm = document.getElementById('url-form');
const urlInput = document.getElementById('source-url');
const openUrl = document.getElementById('open-url');
const stop = document.getElementById('stop');
const expand = document.getElementById('expand');
const stage = document.getElementById('stage');
const canvas = document.getElementById('output');
const context = canvas.getContext('2d', { alpha: false });
const empty = document.getElementById('empty');
const state = document.getElementById('state');
const position = document.getElementById('position');
let session;

function updateControls() {
  sample.disabled = !context || Boolean(session);
  fileInput.disabled = !context || Boolean(session);
  urlInput.disabled = fileInput.disabled;
  openUrl.disabled = fileInput.disabled;
  stop.disabled = !session;
  expand.disabled = canvas.hidden || !stage.requestFullscreen;
}

function finish(message) {
  const previous = session;
  session = undefined;
  if (previous) {
    previous.abort.abort();
    previous.decoder.terminate();
    void previous.audio.close().catch(() => {});
  }
  state.textContent = message;
  updateControls();
}

async function readMediaInfo(decoder) {
  await decoder.ffprobe([
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,duration',
    '-of', 'json', 'input', '-o', 'media.json',
  ]);
  // This core can return -1 even after ffprobe writes a successful result.
  const report = await decoder.readFile('media.json', 'utf8').catch(() => '');
  if (!report) throw new Error('MP4を読み込めませんでした。');
  const info = JSON.parse(report);
  const video = info.streams?.find(stream => stream.codec_type === 'video');
  if (!video) throw new Error('このファイルに映像トラックがありません。');
  const duration = Number(video.duration) || Number(info.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('動画の長さを取得できませんでした。');
  return { duration, hasAudio: info.streams.some(stream => stream.codec_type === 'audio') };
}

async function decodeChunk(decoder, media, offset) {
  const duration = Math.min(secondsPerChunk, media.duration - offset);
  const args = [
    '-v', 'error', '-ss', String(offset), '-i', 'input',
    '-map', '0:v:0', '-t', String(duration), '-vf', videoFilter,
    '-pix_fmt', 'rgba', '-an', '-f', 'rawvideo', 'frames.rgba',
  ];
  if (media.hasAudio) {
    args.push('-map', '0:a:0', '-t', String(duration), '-vn', '-ac', '2', '-ar', String(sampleRate),
      '-af', 'aresample=async=1:first_pts=0', '-c:a', 'pcm_f32le', '-f', 'f32le', 'audio.pcm');
  }
  if (await decoder.exec(args) !== 0) throw new Error('WebAssemblyで映像をデコードできませんでした。');

  const pixels = await decoder.readFile('frames.rgba');
  await decoder.deleteFile('frames.rgba');
  let pcm;
  if (media.hasAudio) {
    const data = await decoder.readFile('audio.pcm');
    await decoder.deleteFile('audio.pcm');
    pcm = new Float32Array(data.buffer, data.byteOffset, data.byteLength / Float32Array.BYTES_PER_ELEMENT);
  }
  return { pixels, pcm, offset, duration };
}

function scheduleAudio(audio, pcm, startTime) {
  if (!pcm?.length) return;
  const channels = 2;
  const buffer = audio.createBuffer(channels, pcm.length / channels, sampleRate);
  for (let channel = 0; channel < channels; channel += 1) {
    const output = buffer.getChannelData(channel);
    for (let index = 0; index < output.length; index += 1) output[index] = pcm[index * channels + channel];
  }
  const source = audio.createBufferSource();
  source.buffer = buffer;
  source.connect(audio.destination);
  source.addEventListener('ended', () => source.disconnect(), { once: true });
  source.start(startTime);
}

function prepareChunk(audio, chunk, previousEnd) {
  const startTime = Math.max(audio.currentTime + .035, previousEnd);
  scheduleAudio(audio, chunk.pcm, startTime);
  return { ...chunk, startTime };
}

function displayChunk(current, chunk) {
  const { audio } = current;
  let lastFrame = -1;
  const frameCount = Math.floor(chunk.pixels.length / bytesPerFrame);
  return new Promise(resolve => {
    function draw() {
      if (session !== current) return resolve();
      const elapsed = audio.currentTime - chunk.startTime;
      if (elapsed >= chunk.duration) return resolve();

      const frame = Math.min(Math.floor(elapsed * fps), frameCount - 1);
      if (frame >= 0 && frame !== lastFrame) {
        const data = new Uint8ClampedArray(chunk.pixels.buffer, chunk.pixels.byteOffset + frame * bytesPerFrame, bytesPerFrame);
        context.putImageData(new ImageData(data, width, height), 0, 0);
        lastFrame = frame;
        if (canvas.hidden) {
          canvas.hidden = false;
          empty.hidden = true;
          updateControls();
        }
      }
      position.value = chunk.offset + Math.max(0, elapsed);
      requestAnimationFrame(draw);
    }
    requestAnimationFrame(draw);
  });
}

async function play(loadBytes, loadingMessage = 'WebAssemblyデコーダーを起動しています…') {
  if (session) return;
  const current = { decoder: new FFmpeg(), audio: new AudioContext(), abort: new AbortController() };
  session = current;
  updateControls();
  canvas.hidden = true;
  empty.hidden = false;
  expand.disabled = true;
  position.hidden = true;
  state.textContent = loadingMessage;
  try {
    const { decoder, audio } = current;
    const [bytes] = await Promise.all([
      loadBytes(current.abort.signal),
      audio.resume(),
      decoder.load({
        coreURL: new URL(`${coreDirectory}ffmpeg-core.js`, import.meta.url).href,
        wasmURL: new URL(`${coreDirectory}ffmpeg-core.wasm`, import.meta.url).href,
      }),
    ]);
    if (session !== current) return;
    await decoder.writeFile('input', bytes);
    const media = await readMediaInfo(decoder);
    state.textContent = '最初の画像をデコードしています…';
    let chunk = await decodeChunk(decoder, media, 0);
    if (!chunk.pixels.length) throw new Error('表示できる画像フレームがありません。');
    if (session !== current) return;
    chunk = prepareChunk(audio, chunk, 0);
    position.max = media.duration;
    position.value = 0;
    position.hidden = false;
    state.textContent = media.hasAudio ? '画像と音声を再生中' : '画像を再生中';
    while (session === current && chunk) {
      const nextOffset = chunk.offset + secondsPerChunk;
      const endTime = chunk.startTime + chunk.duration;
      const nextChunk = nextOffset < media.duration
        ? decodeChunk(decoder, media, nextOffset).then(next => {
          if (session === current) return prepareChunk(audio, next, endTime);
        })
        : undefined;
      const [, next] = await Promise.all([
        displayChunk(current, chunk),
        nextChunk,
      ]);
      chunk = next;
    }
    if (session === current) {
      position.value = position.max;
      finish('再生が完了しました。');
    }
  } catch (error) {
    if (session === current) finish(error instanceof Error ? error.message : '再生を開始できませんでした。');
  }
}

sample.addEventListener('click', () => play(async signal => {
  const response = await fetch('./sample.mp4', { signal });
  if (!response.ok) throw new Error('サンプルを読み込めませんでした。');
  return new Uint8Array(await response.arrayBuffer());
}));

fileInput.addEventListener('change', () => {
  const [file] = fileInput.files;
  fileInput.value = '';
  if (!file) return;
  if (file.size > fileLimit) {
    state.textContent = '200 MB以下のMP4を選んでください。';
    return;
  }
  void play(async () => new Uint8Array(await file.arrayBuffer()));
});

async function fetchMedia(url, signal) {
  let response;
  try {
    response = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error('動画を取得できませんでした。URLと配布元のCORS設定を確認してください。');
  }
  if (!response.ok || !response.body) {
    throw new Error(`動画を取得できませんでした（HTTP ${response.status}）。`);
  }

  const declaredSize = Number(response.headers.get('Content-Length'));
  const contentType = response.headers.get('Content-Type') ?? '';
  if (declaredSize > fileLimit || contentType.startsWith('text/html')) {
    await response.body.cancel();
    throw new Error(declaredSize > fileLimit
      ? '200 MB以下のMP4を指定してください。'
      : '動画ファイル（MP4）に直接つながるURLを指定してください。');
  }

  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > fileLimit) {
        await reader.cancel();
        throw new Error('200 MB以下のMP4を指定してください。');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

urlForm.addEventListener('submit', event => {
  event.preventDefault();
  const url = new URL(urlInput.value.trim());
  if (url.protocol !== 'https:' || url.username || url.password) {
    state.textContent = '認証情報を含まないHTTPSのMP4 URLを指定してください。';
    return;
  }
  if (/(?:^|\.)youtube(?:-nocookie)?\.com$|(?:^|\.)youtu\.be$/.test(url.hostname)) {
    state.textContent = 'YouTubeの視聴ページを開くURLです。配布元のMP4のURLを指定してください。';
    return;
  }
  void play(signal => fetchMedia(url, signal), '動画とWebAssemblyデコーダーを読み込んでいます…');
});

stop.addEventListener('click', () => finish('停止しました。'));
expand.addEventListener('click', () => {
  void stage.requestFullscreen().catch(() => {
    state.textContent = '全画面に切り替えられませんでした。';
  });
});
window.addEventListener('pagehide', () => finish('停止しました。'));
if (!context) state.textContent = 'このブラウザではCanvasを利用できません。';
updateControls();
