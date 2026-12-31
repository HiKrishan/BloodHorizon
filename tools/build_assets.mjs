// BloodHorizon asset builder: converts local Minecraft Java 26.3 data into compact
// Blood-friendly tables (TSV + raw RGBA atlases + WAV audio). Personal use only.
// Usage: node build_assets.mjs [--no-sounds] [--no-lang]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MC_ROOT = process.env.MC_ROOT || 'D:/crit launcher/launcher_data';
const MC_SRC = process.env.MC_SRC || 'D:/Unity/Temp/opencode/minecraft-analysis/src-full';
const MC_DECOMP = process.env.MC_DECOMP || 'D:/Unity/Temp/opencode/minecraft-analysis/src-decomp';
const OUT = process.env.BC_OUT || path.join(HERE, '..', 'assets', 'vanilla');
const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const args = new Set(process.argv.slice(2));

fs.mkdirSync(OUT, { recursive: true });
for (const d of ['ui', 'lang', 'sounds']) fs.mkdirSync(path.join(OUT, d), { recursive: true });
const log = (...a) => console.log('[assets]', ...a);

// ---------------------------------------------------------------- JSON cache
const jsonCache = new Map();
function readJson(p) {
  if (jsonCache.has(p)) return jsonCache.get(p);
  let v = null;
  try { v = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { v = null; }
  jsonCache.set(p, v);
  return v;
}
const ASSETS = path.join(MC_SRC, 'assets', 'minecraft');
const DATA = path.join(MC_SRC, 'data', 'minecraft');
const mc = (p) => p.replace(/^minecraft:/, '').replace(/^assets\/minecraft\//, '');

// ---------------------------------------------------------------- PNG decoder
function paeth(a, b, c) {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not png');
  let pos = 8, w = 0, h = 0, bitDepth = 8, colorType = 6, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') palette = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (interlace) throw new Error('interlaced png unsupported');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const bitsPerPixel = channels * bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const stride = Math.ceil((w * bitsPerPixel) / 8);
  const out = Buffer.alloc(w * h * 4, 255);
  let prev = Buffer.alloc(stride);
  let rp = 0;
  const sample = (row, x, c) => {
    const bitPos = x * bitsPerPixel + c * bitDepth;
    if (bitDepth === 8) return row[bitPos >> 3];
    if (bitDepth === 16) return row[(bitPos >> 3)];
    const byte = row[bitPos >> 3];
    const shift = 8 - bitDepth - (bitPos & 7);
    return (byte >> shift) & ((1 << bitDepth) - 1);
  };
  for (let y = 0; y < h; y++) {
    const f = raw[rp++];
    const line = Buffer.from(raw.subarray(rp, rp + stride)); rp += stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      if (f === 1) line[i] = (line[i] + a) & 255;
      else if (f === 2) line[i] = (line[i] + b) & 255;
      else if (f === 3) line[i] = (line[i] + ((a + b) >> 1)) & 255;
      else if (f === 4) line[i] = (line[i] + paeth(a, b, c)) & 255;
    }
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 255;
      const maxVal = (1 << bitDepth) - 1;
      if (colorType === 0) {
        const v = sample(line, x, 0); const s = bitDepth < 8 ? Math.round((v * 255) / maxVal) : v;
        r = g = b = s;
      } else if (colorType === 2) {
        r = sample(line, x, 0); g = sample(line, x, 1); b = sample(line, x, 2);
      } else if (colorType === 3) {
        const idx = sample(line, x, 0);
        r = palette ? palette[idx * 3] : 0; g = palette ? palette[idx * 3 + 1] : 0; b = palette ? palette[idx * 3 + 2] : 0;
        a = trns && idx < trns.length ? trns[idx] : 255;
      } else if (colorType === 4) {
        r = g = b = sample(line, x, 0); a = sample(line, x, 1);
      } else if (colorType === 6) {
        r = sample(line, x, 0); g = sample(line, x, 1); b = sample(line, x, 2); a = sample(line, x, 3);
      }
      const o = (y * w + x) * 4;
      out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
    }
    prev = line;
  }
  return { w, h, data: out };
}
function loadPng(rel) {
  const p = path.join(ASSETS, 'textures', rel + '.png');
  try { return decodePng(fs.readFileSync(p)); } catch { return null; }
}

// ---------------------------------------------------------------- Atlas
const TILE = 16, ATLAS_TILES = 128, ATLAS_SIZE = TILE * ATLAS_TILES;
const atlasBuf = Buffer.alloc(ATLAS_SIZE * ATLAS_SIZE * 4, 0);
const atlasMap = new Map();
function atlasAdd(key) {
  if (atlasMap.has(key)) return atlasMap.get(key);
  let img = loadPng(key);
  if (!img) return -1;
  const idx = atlasMap.size;
  if (idx >= ATLAS_TILES * ATLAS_TILES) throw new Error('atlas full');
  const tx = (idx % ATLAS_TILES) * TILE, ty = Math.floor(idx / ATLAS_TILES) * TILE;
  for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
    const sx = Math.min(img.w - 1, Math.floor((x * img.w) / TILE));
    const sy = Math.min(img.h - 1, Math.floor((y * img.h) / TILE));
    const so = (sy * img.w + sx) * 4, d = ((ty + y) * ATLAS_SIZE + tx + x) * 4;
    atlasBuf[d] = img.data[so]; atlasBuf[d + 1] = img.data[so + 1]; atlasBuf[d + 2] = img.data[so + 2]; atlasBuf[d + 3] = img.data[so + 3];
  }
  atlasMap.set(key, idx);
  return idx;
}

// ---------------------------------------------------------------- Model resolution
const modelCache = new Map();
function resolveModel(modelPath, depth = 0) {
  const p = mc(modelPath);
  if (modelCache.has(p)) return modelCache.get(p);
  const j = readJson(path.join(ASSETS, 'models', p + '.json'));
  const res = { chain: [p], textures: {}, found: !!j };
  if (j) {
    if (j.parent) {
      const par = resolveModel(j.parent, depth + 1);
      res.chain = res.chain.concat(par.chain);
      res.textures = { ...par.textures };
    }
    if (j.textures) for (const [k, v] of Object.entries(j.textures)) res.textures[k] = v;
  }
  modelCache.set(p, res);
  return res;
}
function resolveTexValue(v, textures, depth = 0) {
  if (typeof v !== 'string' || depth > 12) return null;
  if (v.startsWith('#')) {
    const k = v.slice(1);
    const nxt = textures[k];
    if (nxt === undefined) return null;
    return resolveTexValue(nxt, textures, depth + 1);
  }
  return mc(v).replace(/^textures\//, '');
}
const SPECIAL_KIND_BY_CLASS = [
  [/SlabBlock$/, 'slab'], [/StairBlock$/, 'stairs'], [/RotatedPillarBlock$/, 'pillar'],
  [/DoorBlock$/, 'door'], [/TrapDoorBlock$/, 'trapdoor'], [/FenceGateBlock$/, 'fence_gate'],
  [/FenceBlock$/, 'fence'], [/WallBlock$/, 'wall'], [/CrossCollisionBlock$/, 'pane'],
  [/CarpetBlock$/, 'carpet'], [/BushBlock$/, 'cross'], [/FlowerBlock$/, 'cross'], [/SaplingBlock$/, 'cross'],
  [/CropBlock$/, 'crop'], [/StemBlock$/, 'crop'], [/AttachedStemBlock$/, 'crop'],
  [/TorchBlock$/, 'torch'], [/WallTorchBlock$/, 'torch_wall'], [/RedstoneTorchBlock$/, 'torch'], [/RedstoneWallTorchBlock$/, 'torch_wall'],
  [/ButtonBlock$/, 'button'], [/PressurePlateBlock$/, 'pressure_plate'], [/WeightedPressurePlateBlock/, 'pressure_plate'],
  [/RailBlock$/, 'rail'], [/LadderBlock$/, 'ladder'], [/VineBlock$/, 'vines'], [/LilyPadBlock$/, 'lily_pad'],
  [/CactusBlock$/, 'cactus'], [/SugarCaneBlock$/, 'sugarcane'], [/SnowLayerBlock$/, 'snow_layer'],
  [/FarmBlock$/, 'farmland'], [/LiquidBlock$/, 'liquid'], [/AnvilBlock$/, 'anvil'],
  [/BedBlock$/, 'bed'], [/ChestBlock$/, 'chest'], [/LanternBlock$/, 'lantern'], [/ChainBlock$/, 'chain'],
  [/CandleBlock$/, 'candle'], [/CandleCakeBlock$/, 'candle_cake'],
  [/BannerBlock$/, 'banner'], [/WallBannerBlock$/, 'banner_wall'],
  [/HangingSignBlock$/, 'hanging_sign'], [/WallHangingSignBlock$/, 'hanging_sign_wall'],
  [/SignBlock$/, 'sign'], [/WallSignBlock$/, 'sign_wall'], [/CeilingHangingSignBlock$/, 'hanging_sign'],
  [/SkullBlock$/, 'skull'], [/PlayerHeadBlock$|PlayerWallHeadBlock|WallSkullBlock/, 'skull'],
  [/FlowerPotBlock$/, 'flower_pot'], [/BrewingStandBlock$/, 'brewing_stand'], [/CauldronBlock$/, 'cauldron'],
  [/CampfireBlock$/, 'campfire'], [/ComposterBlock$/, 'composter'], [/BellBlock$/, 'bell'],
  [/EnchantingTableBlock$/, 'enchanting_table'], [/LecternBlock$/, 'lectern'], [/GrindstoneBlock$/, 'grindstone'],
  [/StonecutterBlock$/, 'stonecutter'], [/SmithingTableBlock$/, 'smithing_table'], [/LoomBlock$/, 'loom'],
  [/CartographyTableBlock$/, 'cartography_table'], [/FletchingTableBlock$/, 'fletching_table'],
  [/ScaffoldingBlock$/, 'scaffolding'], [/SlimeBlock$|HoneyBlock$/, 'cube_translucent'],
];
const CHAIN_KIND = [
  [/fence_gate/, 'fence_gate'], [/fence_inventory|fence_post|fence_side/, 'fence'], [/wall_inventory|wall_post|wall_side|wall_tall/, 'wall'],
  [/cross_emissive|cross$/, 'cross'], [/crop/, 'crop'], [/stairs/, 'stairs'], [/slab/, 'slab'], [/door_/, 'door'],
  [/trapdoor_/, 'trapdoor'], [/pane_/, 'pane'], [/carpet/, 'carpet'], [/torch/, 'torch'], [/button/, 'button'],
  [/pressure_plate/, 'pressure_plate'], [/rail_/, 'rail'], [/ladder/, 'ladder'], [/cactus/, 'cactus'],
  [/orientable/, 'cube_orientable'], [/cube_column|stem/, 'pillar'], [/leaves/, 'leaves'], [/cube_all|cube_directional|cube_mirrored|cube$/, 'cube'],
  [/thick_cross|tinted_cross/, 'cross'], [/tint_cube/, 'cube'],
];
// Extra hint from model's first referenced parent chain (textures/kind fallback)
function kindForBlock(b) {
  for (const [re, k] of SPECIAL_KIND_BY_CLASS) if (re.test(b.class)) return k;
  return null;
}
function normalizeTexId(v) {
  if (!v) return null;
  return mc(v).replace(/^textures\//, '').replace(/\.png$/, '');
}

const texKeys = []; // deterministic atlas order
for (const dir of ['block', 'item']) {
  const d = path.join(ASSETS, 'textures', dir);
  if (!fs.existsSync(d)) continue;
  for (const f of fs.readdirSync(d).sort()) if (f.endsWith('.png')) texKeys.push(dir + '/' + f.slice(0, -4));
}
for (const k of texKeys) atlasAdd(k);
log('atlas textures packed:', atlasMap.size);

// ---------------------------------------------------------------- Registry dump
const dump = JSON.parse(fs.readFileSync(path.join(HERE, 'registry_dump.json'), 'utf8'));
const blocks = dump.blocks, items = dump.items, entities = dump.entities;
const blockByPath = new Map();
for (const b of blocks) blockByPath.set(mc(b.id), b);
const itemByPath = new Map();
for (const it of items) itemByPath.set(mc(it.id), it);
const itemBlock = new Map();
for (const it of items) if (it.block) itemBlock.set(mc(it.block), mc(it.id));

function blockstateDefaultModel(name) {
  const bs = readJson(path.join(ASSETS, 'blockstates', name + '.json'));
  if (!bs) return null;
  const pickVariant = (v) => {
    if (!v) return null;
    if (Array.isArray(v)) return v[0] && v[0].model ? v[0].model : null;
    return v.model || null;
  };
  if (bs.variants) {
    const keys = Object.keys(bs.variants);
    const pref = keys.includes('') ? '' : keys[0];
    const m = pickVariant(bs.variants[pref]);
    if (m) return m;
  }
  if (bs.multipart && bs.multipart.length) {
    for (const part of bs.multipart) {
      const m = pickVariant(part.apply);
      if (m) return m;
    }
  }
  return null;
}

function blockGeomInfo(b) {
  const name = mc(b.id);
  let kind = kindForBlock(b);
  let modelPath = blockstateDefaultModel(name);
  if (!modelPath) modelPath = 'minecraft:block/' + name;
  const model = resolveModel(modelPath);
  const textures = {};
  for (const k of Object.keys(model.textures)) {
    const v = resolveTexValue(model.textures[k], model.textures);
    if (v) textures[k] = v;
  }
  if (!kind) {
    for (const c of model.chain) {
      const cc = mc(c);
      let hit = null;
      for (const [re, k] of CHAIN_KIND) if (re.test(cc)) { hit = k; break; }
      if (hit) { kind = hit; break; }
    }
  }
  if (!kind) kind = 'cube';
  // kind refinements
  const cls = b.class;
  if ((kind === 'cube' || kind === 'cube_orientable' || kind === 'pillar') && cls === 'net.minecraft.world.level.block.Block') {
    // leaves/tinted cubes are still cubes; opaque flag handles culling
  }
  // Resolve face keys for convenience (cube family)
  const get = (...names) => { for (const n of names) if (textures[n]) return textures[n]; return null; };
  const faces = {
    px: get('east', 'side', 'all', 'particle'),
    nx: get('west', 'side', 'all', 'particle'),
    py: get('up', 'top', 'end', 'all', 'particle'),
    ny: get('down', 'bottom', 'end', 'all', 'particle'),
    pz: get('south', 'side', 'all', 'particle'),
    nz: get('north', 'front', 'side', 'all', 'particle'),
    tex: get('cross', 'texture', 'all', 'particle', 'side', 'top', 'up', 'end'),
    tex2: get('side', 'all', 'particle'),
    top: get('top', 'up', 'end', 'all', 'particle', 'side'),
    side: get('side', 'all', 'particle', 'top'),
    front: get('front', 'north', 'side', 'all', 'particle'),
    inner: get('inner', 'side', 'all', 'particle'),
    bottom: get('bottom', 'down', 'end', 'all', 'particle', 'side'),
  };
  const out = {};
  for (const [k, v] of Object.entries(faces)) { if (v) { atlasAdd(v); out[k] = v; } }
  return { kind, tex: out, modelPath };
}

const NON_FULL_KINDS = new Set(['slab', 'stairs', 'door', 'trapdoor', 'fence', 'fence_gate', 'wall', 'pane', 'carpet', 'cross', 'crop', 'torch', 'torch_wall', 'button', 'pressure_plate', 'rail', 'ladder', 'vines', 'lily_pad', 'cactus', 'sugarcane', 'snow_layer', 'farmland', 'liquid', 'bed', 'lantern', 'chain', 'candle', 'candle_cake', 'banner', 'banner_wall', 'sign', 'sign_wall', 'hanging_sign', 'hanging_sign_wall', 'flower_pot', 'brewing_stand', 'cauldron', 'campfire', 'composter', 'bell', 'enchanting_table', 'lectern', 'grindstone', 'stonecutter', 'smithing_table', 'loom', 'cartography_table', 'fletching_table', 'scaffolding', 'chest', 'anvil', 'skull', 'cactus', 'sugarcane']);
const NO_SOLID_KINDS = new Set(['cross', 'crop', 'torch', 'torch_wall', 'button', 'pressure_plate', 'rail', 'ladder', 'vines', 'lily_pad', 'sugarcane', 'liquid', 'banner', 'banner_wall', 'sign', 'sign_wall', 'hanging_sign', 'hanging_sign_wall', 'flower_pot', 'candle', 'candle_cake', 'carpet', 'snow_layer', 'fire']);
const TINT_HINTS = [/grass_block$/, /^grass$/, /fern$/, /tall_grass$/, /^potted_/, /leaves$/, /^vine$/, /^lily_pad$/, /sugar_cane$/, /water$/, /waterlogged/];

const blockLines = [];
const blockNum = new Map();
const blockInfo = new Map();
{
  let num = 0;
  for (const b of blocks) {
    const name = mc(b.id);
    blockNum.set(name, num);
    const gi = blockGeomInfo(b);
    const cls = b.class.split('.').pop();
    const air = !!b.air;
    const liquid = !!b.liquid || cls === 'LiquidBlock';
    const opaqueClass = /(LeavesBlock|GlassBlock|StainedGlassBlock|TintedGlassBlock|IceBlock|WaterIceBlock|LiquidBlock|BubbleColumnBlock|MovingPistonBlock|PistonHeadBlock|SlimeBlock|HoneyBlock|FrostedIceBlock|NetherPortalBlock|EndPortalBlock|EndGatewayBlock|BarrierBlock|StructureVoidBlock|SculkVeinBlock|LightBlock|PowderSnowBlock)$/.test(b.class);
    const opaque = (gi.kind === 'cube' || gi.kind === 'cube_orientable' || gi.kind === 'pillar') && cls === 'Block' && !opaqueClass && !air && !liquid;
    const nonFull = NON_FULL_KINDS.has(gi.kind) || cls === 'Block' && false;
    const fullCube = !air && !liquid && (gi.kind === 'cube' || gi.kind === 'cube_orientable' || gi.kind === 'pillar' || gi.kind === 'leaves' || gi.kind === 'cube_translucent');
    const solid = !air && !liquid && !NO_SOLID_KINDS.has(gi.kind) && (fullCube || !nonFull || ['chest', 'anvil'].includes(gi.kind));
    const tint = TINT_HINTS.some(re => re.test(name)) || /LeavesBlock$/.test(b.class) || /GrassBlock|TallGrass|Fern|VineBlock|LilyPadBlock|SugarCaneBlock|TintedBlock/.test(cls);
    const cutout = /LeavesBlock$|GlassBlock$|StainedGlassBlock$|BarsBlock$|CrossCollisionBlock$|BushBlock$|FlowerBlock$|SaplingBlock$|CropBlock$|StemBlock$|TorchBlock$|WallTorchBlock$|RedstoneTorchBlock$|RedstoneWallTorchBlock$|FireBlock$|SoulFireBlock$|VineBlock$|LadderBlock$|RailBlock$|LilyPadBlock$|SugarCaneBlock$|CactusBlock$|FlowerPotBlock$|DoorBlock$|TrapDoorBlock$|FenceBlock$|WallBlock$|FenceGateBlock$|ScaffoldingBlock$|LanternBlock$|ChainBlock$|CandleBlock$|CandleCakeBlock$|BrewingStandBlock$|CampfireBlock$|SignBlock$|WallSignBlock$|HangingSignBlock$|WallHangingSignBlock$|ButtonBlock$|PressurePlateBlock$|WeightedPressurePlateBlock$|AnvilBlock$|BellBlock$|SkullBlock$|WallSkullBlock$|PlayerHeadBlock$|PlayerWallHeadBlock$|SculkVeinBlock$|SnowLayerBlock$|CarpetBlock$|PointedDripstoneBlock$|AmethystClusterBlock$|MultifaceBlock$|GlowLichenBlock$|CocoaBlock$/.test(cls) || ['cross', 'crop', 'torch', 'torch_wall', 'door', 'trapdoor', 'fence', 'fence_gate', 'wall', 'pane', 'ladder', 'vines', 'lily_pad', 'sugarcane', 'cactus', 'button', 'pressure_plate', 'rail', 'sign', 'sign_wall', 'hanging_sign', 'hanging_sign_wall', 'lantern', 'chain', 'candle', 'candle_cake', 'flower_pot', 'brewing_stand', 'campfire', 'banner', 'banner_wall', 'carpet', 'snow_layer', 'skull', 'scaffolding', 'bed'].includes(gi.kind);
    const gravity = /FallingBlock$/.test(cls) || ['sand', 'red_sand', 'gravel', 'anvil', 'chipped_anvil', 'damaged_anvil', 'suspicious_sand', 'suspicious_gravel', 'dragon_egg'].includes(name);
    const replaceable = !!b.replaceable || ['air', 'cave_air', 'void_air', 'water', 'lava', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'seagrass', 'tall_seagrass', 'fire', 'soul_fire', 'snow', 'vine', 'light', 'structure_void', 'bubble_column', 'nether_sprouts', 'warped_roots', 'crimson_roots', 'hanging_roots', 'pale_hanging_moss', 'glow_lichen', 'short_dry_grass', 'tall_dry_grass', 'bush', 'firefly_bush', 'leaf_litter', 'sweet_berry_bush'].includes(name);
    const texParts = Object.entries(gi.tex).map(([k, v]) => k + '=' + v);
    const flags = [opaque ? 'o' : '', solid ? 's' : '', fullCube ? 'f' : '', cutout ? 'c' : '', liquid ? 'l' : '', tint ? 't' : '', gravity ? 'g' : '', replaceable ? 'r' : '', air ? 'a' : ''].join('');
    const hardness = typeof b.destroyTime === 'number' ? b.destroyTime : 0;
    const blast = typeof b.explosionResistance === 'number' ? b.explosionResistance : 0;
    const sm = /location=minecraft:block\.([a-z_]+)\./.exec(b.sound || '');
    const sound = sm ? sm[1] : 'stone';
    const light = b.light || 0;
    const line = [num, name, gi.kind, hardness, blast, light, flags || '-', sound, texParts.join(';') || '-', (itemBlock.get(name) || '-'), cls].join('\t');
    blockLines.push(line);
    blockInfo.set(name, { num, name, kind: gi.kind, hardness, blast, light, flags, sound, tex: gi.tex, icon: null, cls });
    num++;
  }
}
fs.writeFileSync(path.join(OUT, 'blocks.tsv'), blockLines.join('\n') + '\n');

// ---------------------------------------------------------------- Item icons
function itemIconFor(name) {
  // Prefer modern item definition -> model -> first texture.
  const def = readJson(path.join(ASSETS, 'items', name + '.json'));
  let modelPaths = [];
  const collect = (o, depth = 0) => {
    if (!o || depth > 8) return;
    if (typeof o === 'string') { modelPaths.push(o); return; }
    if (Array.isArray(o)) { for (const x of o) collect(x, depth + 1); return; }
    if (o.model) collect(o.model, depth + 1);
    if (o.models) collect(o.models, depth + 1);
    if (o.fallback) collect(o.fallback, depth + 1);
  };
  if (def && def.model) collect(def.model);
  for (const mp of modelPaths) {
    const m = resolveModel(mp);
    if (!m.found) continue;
    const tex = {};
    for (const k of Object.keys(m.textures)) { const v = resolveTexValue(m.textures[k], m.textures); if (v) tex[k] = v; }
    const pick = tex.layer0 || tex.all || tex.particle || tex.side || tex.top || tex.texture || tex.cross || tex.end;
    if (pick) return pick;
  }
  // Fallbacks
  for (const k of ['item/' + name, 'block/' + name]) if (fs.existsSync(path.join(ASSETS, 'textures', k + '.png'))) return k;
  const bi = blockInfo.get(name);
  if (bi) return bi.tex.tex || bi.tex.side || bi.tex.px || null;
  const stem = name.replace(/^[a-z]+_/, '');
  for (const k of ['item/' + stem, 'block/' + name + '_side', 'block/' + stem]) if (fs.existsSync(path.join(ASSETS, 'textures', k + '.png'))) return k;
  return null;
}

// ---------------------------------------------------------------- Item/Java property parsing
const itemsJava = fs.readFileSync(path.join(MC_DECOMP, 'net/minecraft/world/item/Items.java'), 'utf8');
const foodsJava = fs.readFileSync(path.join(MC_DECOMP, 'net/minecraft/world/food/Foods.java'), 'utf8');
const foodDefs = new Map();
for (const m of foodsJava.matchAll(/public static final FoodProperties ([A-Z0-9_]+)\s*=\s*(.*?);/g)) {
  const body = m[2];
  const nut = body.match(/nutrition\((\d+)\)/);
  const sat = body.match(/saturationModifier\(([\d.]+)F?\)/);
  let nutrition = nut ? +nut[1] : null, saturation = sat ? +sat[1] : null;
  if (nutrition === null) {
    const stew = body.match(/stew\((\d+)\)/);
    const always = body.match(/alwaysEdible\(\)/);
    if (stew) { nutrition = +stew[1]; saturation = 0.72; }
    else if (body.includes('FAST_FOOD')) { nutrition = 1; saturation = 0.3; }
    else if (body.includes('meat')) { nutrition = 4; saturation = 0.5; }
  }
  if (nutrition !== null) foodDefs.set(m[1], { nutrition, saturation: saturation ?? 0.6 });
}
// food helper definitions (e.g., stew(int), meat(...)) — inspect inline builder args too.
const itemProp = new Map();
for (const m of itemsJava.matchAll(/public static final (?:Item|ColorCollection<Item>) ([A-Z0-9_]+)\s*=\s*(?:registerItem|registerBlock)\b([\s\S]*?);/g)) {
  const constName = m[1], body = m[2];
  const p = { maxStack: null, maxDamage: 0, food: null, foodSat: 0 };
  const st = body.match(/\.stacksTo\((\d+)\)/); if (st) p.maxStack = +st[1];
  const dur = body.match(/\.durability\((\d+)\)/); if (dur) p.maxDamage = +dur[1];
  let fm = body.match(/\.food\(Foods\.([A-Z0-9_]+)/);
  if (fm && foodDefs.has(fm[1])) { p.food = foodDefs.get(fm[1]).nutrition; p.foodSat = foodDefs.get(fm[1]).saturation; }
  else {
    const inlineFood = body.match(/new FoodProperties\.Builder\(\)\.nutrition\((\d+)\)\.saturationModifier\(([\d.]+)F?\)/);
    if (inlineFood) { p.food = +inlineFood[1]; p.foodSat = +inlineFood[2]; }
  }
  itemProp.set(constName, p);
}
// Classes & material helpers
const TIERS = {
  WOODEN: { level: 0, speed: 2, dur: 59, bonus: 0 }, WOOD: { level: 0, speed: 2, dur: 59, bonus: 0 },
  STONE: { level: 1, speed: 4, dur: 131, bonus: 1 }, IRON: { level: 2, speed: 6, dur: 250, bonus: 2 },
  COPPER: { level: 2, speed: 5, dur: 190, bonus: 1 }, DIAMOND: { level: 3, speed: 8, dur: 1561, bonus: 3 },
  GOLDEN: { level: 0, speed: 12, dur: 32, bonus: 0 }, GOLD: { level: 0, speed: 12, dur: 32, bonus: 0 },
  NETHERITE: { level: 4, speed: 9, dur: 2031, bonus: 4 },
};
function itemProps(id, it, blockName) {
  const U = id.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  let p = itemProp.get(U) || {};
  let maxStack = p.maxStack ?? (p.maxDamage ? 1 : 64);
  let maxDamage = p.maxDamage || 0;
  let food = p.food || 0, foodSat = p.foodSat || 0;
  let toolKind = 'none', tier = 'none';
  const cls = it.class.split('.').pop();
  const m = U.match(/^(WOODEN|STONE|IRON|GOLDEN|DIAMOND|NETHERITE|COPPER)_(SWORD|PICKAXE|AXE|SHOVEL|HOE|SPEAR)$/);
  if (m) {
    const t = TIERS[m[1]];
    tier = m[1].toLowerCase(); toolKind = m[2].toLowerCase();
    if (maxDamage === 0) maxDamage = t.dur;
    if (!p.maxStack) maxStack = 1;
  } else if (/^(WOODEN|STONE|IRON|GOLDEN|DIAMOND|NETHERITE|COPPER)_/.test(U) && /(HELMET|CHESTPLATE|LEGGINGS|BOOTS)$/.test(U)) {
    const t = TIERS[U.split('_')[0].replace('WOODEN', 'WOOD').replace('GOLDEN', 'GOLD')];
    maxStack = 1; if (maxDamage === 0) maxDamage = t ? t.dur * 11 / 3 | 0 : 100;
  } else if (cls === 'MaceItem') {
    toolKind = 'mace'; tier = 'diamond'; maxStack = 1; if (maxDamage === 0) maxDamage = 500;
  } else if (cls === 'TridentItem') {
    toolKind = 'trident'; tier = 'netherite'; maxStack = 1; if (maxDamage === 0) maxDamage = 250;
  } else if (cls === 'ShearsItem') {
    toolKind = 'shears'; tier = 'iron'; maxStack = 1; if (maxDamage === 0) maxDamage = 238;
  } else if (cls === 'FishingRodItem' || cls === 'FlintAndSteelItem' || cls === 'BowItem' || cls === 'CrossbowItem' || cls === 'ShieldItem' || cls === 'ElytraItem') {
    maxStack = 1; if (maxDamage === 0) maxDamage = cls === 'ShieldItem' ? 336 : cls === 'ElytraItem' ? 432 : cls === 'FishingRodItem' ? 64 : cls === 'FlintAndSteelItem' ? 64 : 384;
  } else if (cls === 'ArmorItem') {
    maxStack = 1;
  }
  // Known stack-size exceptions not always set explicitly in registration source
  const KNOWN_16 = /^(egg|blue_egg|brown_egg|ender_pearl|snowball|experience_bottle|honey_bottle|banner|.*_banner|sign|.*_sign|hanging_sign|.*_hanging_sign)$/;
  if (p.maxStack === undefined || p.maxStack === null) {
    if (maxDamage > 0 || ['BoatItem', 'MinecartItem', 'BannerItem', 'SignItem', 'HangingSignItem', 'ShulkerBoxItem'].includes(cls)) maxStack = 1;
    else if (KNOWN_16.test(id)) maxStack = 16;
    else if (['potion', 'splash_potion', 'lingering_potion', 'ominous_bottle', 'milk_bucket', 'lava_bucket', 'water_bucket', 'cod_bucket', 'salmon_bucket', 'pufferfish_bucket', 'tropical_fish_bucket', 'axolotl_bucket', 'tadpole_bucket'].includes(id)) maxStack = 1;
    else if (['bucket', 'powder_snow_bucket'].includes(id)) maxStack = 16;
  }
  if (maxStack === 64 && maxDamage > 0) maxStack = 1;
  return { maxStack, maxDamage, food, foodSat, toolKind, tier };
}

const itemLines = [];
const itemNum = new Map();
{
  let num = 0;
  for (const it of items) {
    const name = mc(it.id);
    itemNum.set(name, num);
    const blockName = it.block ? mc(it.block) : '-';
    const p = itemProps(name, it, blockName);
    let icon = itemIconFor(name);
    if (icon) atlasAdd(icon);
    if (!icon) icon = 'item/barrier';
    const cls = it.class.split('.').pop();
    itemLines.push([num, name, blockName, p.maxStack, p.maxDamage, p.food, p.foodSat, p.toolKind, p.tier, cls, icon].join('\t'));
    num++;
  }
}
fs.writeFileSync(path.join(OUT, 'items.tsv'), itemLines.join('\n') + '\n');
log('blocks', blockLines.length, 'items', itemLines.length, 'atlas', atlasMap.size);

// ---------------------------------------------------------------- Tags & recipes
const itemTags = new Map();
function loadTags(dir, map, prefix = '') {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    const full = path.join(dir, f);
    const st = fs.statSync(full);
    if (st.isDirectory()) loadTags(full, map, prefix + f + '/');
    else if (f.endsWith('.json')) {
      const j = readJson(full);
      if (j && Array.isArray(j.values)) map.set(prefix + f.slice(0, -5), j.values);
    }
  }
}
loadTags(path.join(DATA, 'tags', 'item'), itemTags);
function resolveTag(tagName, depth = 0) {
  if (depth > 16) return [];
  const vals = itemTags.get(mc(tagName)) || [];
  const out = new Set();
  for (const v of vals) {
    if (typeof v !== 'string') continue;
    if (v.startsWith('#')) for (const x of resolveTag(v.slice(1), depth + 1)) out.add(x);
    else out.add(mc(v));
  }
  return [...out];
}
function ingredientList(ing) {
  if (ing === null || ing === undefined) return null;
  if (typeof ing === 'string') {
    if (ing.startsWith('#')) return resolveTag(ing);
    return [mc(ing)];
  }
  if (Array.isArray(ing)) { const s = new Set(); for (const x of ing) for (const y of (ingredientList(x) || [])) s.add(y); return [...s]; }
  if (typeof ing === 'object') {
    if (ing.tag) return resolveTag(ing.tag);
    if (ing.item) return [mc(ing.item)];
    if (ing.id) return [mc(ing.id)];
    if (ing.ingredients) return ingredientList(ing.ingredients);
  }
  return [];
}
function resultInfo(res) {
  if (typeof res === 'string') return { id: mc(res), count: 1 };
  if (res && typeof res === 'object') return { id: mc(res.id || res.item || ''), count: res.count || 1 };
  return { id: '', count: 1 };
}
const knownItems = new Set(items.map(it => mc(it.id)));
const recipeLines = [];
const recipeStats = {};
function walkRecipeDir(dir, prefix = '') {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, f);
    const st = fs.statSync(full);
    if (st.isDirectory()) { walkRecipeDir(full, prefix + f + '/'); continue; }
    if (!f.endsWith('.json')) continue;
    const r = readJson(full); if (!r) continue;
    const type = mc(r.type || '');
    recipeStats[type] = (recipeStats[type] || 0) + 1;
    if (type === 'crafting_shaped') {
      const res = resultInfo(r.result);
      const pat = r.pattern || [];
      const key = r.key || {};
      const cells = [];
      let bad = false, maxW = 0;
      for (const row of pat) {
        maxW = Math.max(maxW, [...row].length);
      }
      for (const row of pat) {
        const chars = [...row];
        for (let x = 0; x < maxW; x++) {
          const ch = chars[x] || ' ';
          if (ch === ' ') { cells.push('*'); continue; }
          const ing = ingredientList(key[ch]);
          if (!ing || ing.length === 0) { bad = true; cells.push('*'); } else cells.push(ing.join('|'));
        }
      }
      if (bad || !res.id || !knownItems.has(res.id)) continue;
      recipeLines.push(['shaped', res.id, res.count, maxW, pat.length, cells.join(';')].join('\t'));
    } else if (type === 'crafting_shapeless') {
      const res = resultInfo(r.result);
      const ings = (r.ingredients || []).map(ingredientList);
      if (!res.id || !knownItems.has(res.id) || ings.some(x => !x || x.length === 0)) continue;
      recipeLines.push(['shapeless', res.id, res.count, ings.length, ings.map(x => x.join('|')).join(';')].join('\t'));
    } else if (['smelting', 'blasting', 'smoking', 'campfire_cooking', 'stonecutting'].includes(type)) {
      const res = resultInfo(r.result);
      const ings = ingredientList(r.ingredient);
      if (!res.id || !knownItems.has(res.id) || !ings || ings.length === 0) continue;
      const xp = r.experience ?? 0;
      const time = r.cookingtime ?? r.cookingTime ?? (type === 'stonecutting' ? 0 : 200);
      const kind = type === 'stonecutting' ? 'stonecut' : type;
      recipeLines.push([kind, res.id, res.count, ings.join('|'), xp, time].join('\t'));
    }
  }
}
walkRecipeDir(path.join(DATA, 'recipe'));
fs.writeFileSync(path.join(OUT, 'recipes.tsv'), recipeLines.join('\n') + '\n');
log('recipes kept', recipeLines.length, JSON.stringify(recipeStats));

// ---------------------------------------------------------------- Drops
function parseCount(c) {
  if (c === undefined || c === null) return [1, 1];
  if (typeof c === 'number') return [c, c];
  if (typeof c === 'object') {
    if (c.type === 'minecraft:uniform' || c.min !== undefined) return [c.min ?? 1, c.max ?? 1];
    if (c.type === 'minecraft:constant' && c.value !== undefined) return [c.value, c.value];
  }
  return [1, 1];
}
function condChance(conds) {
  let chance = 1;
  for (const c of conds || []) {
    const ct = c.condition ? mc(c.condition) : (c.type ? mc(c.type) : '');
    if (ct === 'random_chance' || ct === 'random_chance_with_enchanted_bonus') chance *= (c.chance ?? 0.5);
    if (ct === 'table_bonus') chance *= 0.05; // approximate survival drop rate
    if (ct === 'inverted' || ct === 'alternative' || ct === 'all_of' || ct === 'any_of') { /* approximate as pass */ }
    if (ct === 'tool/can_silk_touch' || ct === 'match_tool') return 0; // not in default survival context
  }
  return chance;
}
function resolveLootEntry(e, ctx) {
  if (!e) return [];
  const type = mc(e.type || '');
  if (type === 'alternatives') {
    for (const child of e.children || []) {
      if (condChance(child.conditions) > 0) {
        const r = resolveLootEntry(child, ctx);
        if (r.length) return r;
      }
    }
    return [];
  }
  if (type === 'group') { const out = []; for (const c of e.children || []) out.push(...resolveLootEntry(c, ctx)); return out; }
  if (type === 'item') {
    const chance = condChance(e.conditions) * ctx.chance;
    if (chance <= 0) return [];
    const [mn, mx] = parseCount(e.count ?? (e.functions || []).find(f => mc(f.function || '') === 'set_count')?.count);
    return [{ item: mc(e.name || ''), min: mn, max: mx, chance }];
  }
  return [];
}
function parseBlockDrop(name) {
  const j = readJson(path.join(DATA, 'loot_table', 'blocks', name + '.json'));
  if (!j) return null;
  const out = [];
  for (const pool of j.pools || []) {
    const rolls = pool.rolls ?? 1;
    let chanceMult = condChance(pool.conditions);
    if (chanceMult <= 0) continue;
    let chosen = [];
    for (const e of pool.entries || []) {
      if (chanceMult < 1) {
        // pool-level random chance: apply to first viable entry
        const r = resolveLootEntry(e, { chance: chanceMult });
        if (r.length) { chosen = r; break; }
      } else {
        const r = resolveLootEntry(e, { chance: 1 });
        if (r.length) { chosen = r; break; }
      }
    }
    out.push(...chosen);
  }
  return out;
}
const dropLines = [];
const KNOWN_DROPS = {
  stone: [['cobblestone', 1, 1, 1]], grass_block: [['dirt', 1, 1, 1]], mycelium: [['dirt', 1, 1, 1]], podzol: [['dirt', 1, 1, 1]],
  farmland: [['dirt', 1, 1, 1]], dirt_path: [['dirt', 1, 1, 1]], coal_ore: [['coal', 1, 1, 1]], deepslate_coal_ore: [['coal', 1, 1, 1]],
  iron_ore: [['raw_iron', 1, 1, 1]], deepslate_iron_ore: [['raw_iron', 1, 1, 1]], copper_ore: [['raw_copper', 2, 5, 1]], deepslate_copper_ore: [['raw_copper', 2, 5, 1]],
  gold_ore: [['raw_gold', 1, 1, 1]], deepslate_gold_ore: [['raw_gold', 1, 1, 1]], redstone_ore: [['redstone', 4, 5, 1]], deepslate_redstone_ore: [['redstone', 4, 5, 1]],
  lapis_ore: [['lapis_lazuli', 4, 9, 1]], deepslate_lapis_ore: [['lapis_lazuli', 4, 9, 1]], diamond_ore: [['diamond', 1, 1, 1]], deepslate_diamond_ore: [['diamond', 1, 1, 1]],
  emerald_ore: [['emerald', 1, 1, 1]], deepslate_emerald_ore: [['emerald', 1, 1, 1]], nether_gold_ore: [['gold_nugget', 2, 6, 1]],
  nether_quartz_ore: [['quartz', 1, 1, 1]], ancient_debris: [['ancient_debris', 1, 1, 1]],
  gravel: [['gravel', 1, 1, 1], ['flint', 1, 1, 0.1]], oak_leaves: [['oak_sapling', 1, 1, 0.05], ['stick', 1, 2, 0.02]],
  tall_grass: [['wheat_seeds', 1, 1, 0.125]], short_grass: [['wheat_seeds', 1, 1, 0.125]], fern: [['wheat_seeds', 1, 1, 0.125]],
  dead_bush: [['stick', 1, 2, 1]], clay: [['clay_ball', 4, 4, 1]], glowstone: [['glowstone_dust', 2, 4, 1]],
  snow_layer: [['snowball', 1, 1, 1]], snow_block: [['snowball', 4, 4, 1]], melon: [['melon_slice', 3, 7, 1]],
  wheat: [['wheat', 1, 1, 1], ['wheat_seeds', 1, 3, 1]].slice(0, 1), sweet_berry_bush: [['sweet_berries', 1, 1, 1]],
  sugar_cane: [['sugar_cane', 1, 1, 1]], sea_pickle: [['sea_pickle', 1, 1, 1]], turtle_egg: [['turtle_egg', 1, 1, 1]],
};
for (const b of blocks) {
  const name = mc(b.id);
  if (['air', 'cave_air', 'void_air', 'water', 'lava', 'fire', 'soul_fire', 'barrier', 'light', 'structure_void', 'moving_piston', 'bubble_column', 'end_portal', 'end_gateway', 'nether_portal', 'frosted_ice', 'piston_head', 'tall_grass', 'tall_seagrass', 'large_fern', 'wall_torch', 'soul_wall_torch', 'redstone_wall_torch'].includes(name)) continue;
  let drops = [];
  if (KNOWN_DROPS[name]) drops = KNOWN_DROPS[name].map(d => ({ item: d[0], min: d[1], max: d[2], chance: d[3] }));
  else {
    try { drops = parseBlockDrop(name) || []; } catch { drops = []; }
  }
  if (!drops.length) {
    // fall back to self drop when the block has an item form; plants/tall halves drop nothing by default
    const bi = itemBlock.get(name);
    const selfItem = bi && knownItems.has(name) ? name : null;
    if (selfItem) drops = [{ item: selfItem, min: 1, max: 1, chance: 1 }];
  }
  drops = drops.filter(d => d.item && knownItems.has(d.item) && !['air'].includes(d.item));
  if (drops.length) {
    for (const d of drops) dropLines.push([name, d.item, d.min, d.max, d.chance].join('\t'));
  }
}
fs.writeFileSync(path.join(OUT, 'drops.tsv'), dropLines.join('\n') + '\n');
log('drop rows', dropLines.length);

// ---------------------------------------------------------------- UI raw textures
const uiList = [
  ['font/ascii', 'textures/font/ascii.png'],
  ['title/minecraft', 'textures/gui/title/minecraft.png'],
  ['title/edition', 'textures/gui/title/edition.png'],
  ['hud/hotbar', 'textures/gui/sprites/hud/hotbar.png'],
  ['hud/hotbar_selection', 'textures/gui/sprites/hud/hotbar_selection.png'],
  ['hud/heart/container', 'textures/gui/sprites/hud/heart/container.png'],
  ['hud/heart/full', 'textures/gui/sprites/hud/heart/full.png'],
  ['hud/heart/half', 'textures/gui/sprites/hud/heart/half.png'],
  ['hud/food_full', 'textures/gui/sprites/hud/food_full.png'],
  ['hud/food_half', 'textures/gui/sprites/hud/food_half.png'],
  ['hud/food_empty', 'textures/gui/sprites/hud/food_empty.png'],
  ['hud/crosshair', 'textures/gui/sprites/hud/crosshair.png'],
  ['hud/exp_bg', 'textures/gui/sprites/hud/experience_bar_background.png'],
  ['hud/exp_fg', 'textures/gui/sprites/hud/experience_bar_progress.png'],
  ['hud/armor_empty', 'textures/gui/sprites/hud/armor_empty.png'],
  ['hud/armor_full', 'textures/gui/sprites/hud/armor_full.png'],
  ['hud/armor_half', 'textures/gui/sprites/hud/armor_half.png'],
  ['container/inventory', 'textures/gui/container/inventory.png'],
  ['container/crafting_table', 'textures/gui/container/crafting_table.png'],
  ['container/furnace', 'textures/gui/container/furnace.png'],
  ['container/generic_54', 'textures/gui/container/generic_54.png'],
  ['container/dispenser', 'textures/gui/container/dispenser.png'],
  ['container/hopper', 'textures/gui/container/hopper.png'],
  ['container/villager', 'textures/gui/container/villager.png'],
  ['container/brewing_stand', 'textures/gui/container/brewing_stand.png'],
  ['container/enchanting_table', 'textures/gui/container/enchanting_table.png'],
  ['container/anvil', 'textures/gui/container/anvil.png'],
  ['container/beacon', 'textures/gui/container/beacon.png'],
  ['container/shulker_box', 'textures/gui/container/shulker_box.png'],
  ['container/creative_inventory/tab_items', 'textures/gui/container/creative_inventory/tab_items.png'],
  ['widgets', 'textures/gui/widgets.png'],
  ['widgets_old', 'textures/gui/widgets.png'],
  ['options_background', 'textures/gui/options_background.png'],
  ['menu_background', 'textures/gui/menu_background.png'],
  ['header_separator', 'textures/gui/header_separator.png'],
  ['footer_separator', 'textures/gui/footer_separator.png'],
  ['icons/icon_16', 'textures/gui/title/minecraft.png'],
];
const uiLines = [];
for (const [key, rel] of uiList) {
  let img = null;
  try { img = decodePng(fs.readFileSync(path.join(ASSETS, rel))); } catch { img = null; }
  if (!img) continue;
  const file = key + '.rgba';
  const dst = path.join(OUT, 'ui', file);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.writeFileSync(dst, img.data);
  uiLines.push([key, img.w, img.h, 'ui/' + file].join('\t'));
}
// GUI sprites in the newer sprites atlas layout (icons, slots) live under textures/gui/sprites; pack into ui
function addUi(key, rel) {
  try {
    const img = decodePng(fs.readFileSync(path.join(ASSETS, rel)));
    const file = key + '.rgba'; const dst = path.join(OUT, 'ui', file);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, img.data);
    uiLines.push([key, img.w, img.h, 'ui/' + file].join('\t'));
  } catch {}
}
// known widgets path variants
for (const [k, rel] of [
  ['button', 'textures/gui/sprites/widget/button.png'], ['button_highlighted', 'textures/gui/sprites/widget/button_highlighted.png'],
  ['button_disabled', 'textures/gui/sprites/widget/button_disabled.png'],
  ['text_field', 'textures/gui/sprites/widget/text_field.png'],
  ['text_field_highlighted', 'textures/gui/sprites/widget/text_field_highlighted.png'],
  ['slot', 'textures/gui/sprites/container/slot.png'],
  ['slot_highlight_back', 'textures/gui/sprites/container/slot_highlight_back.png'],
  ['slot_highlight_front', 'textures/gui/sprites/container/slot_highlight_front.png'],
  ['inventory/tab_top_selected_1', 'textures/gui/sprites/container/creative_inventory/tab_top_selected_1.png'],
]) addUi(k, rel);
fs.writeFileSync(path.join(OUT, 'ui.tsv'), uiLines.join('\n') + '\n');
log('ui textures', uiLines.length);

// ---------------------------------------------------------------- Entities
const entLines = [];
for (const e of entities) {
  entLines.push([mc(e.id), e.width, e.height, e.class.split('.').pop(), e.category, e.fireImmune ? 1 : 0].join('\t'));
}
fs.writeFileSync(path.join(OUT, 'entities.tsv'), entLines.join('\n') + '\n');

// ---------------------------------------------------------------- Atlas write
fs.writeFileSync(path.join(OUT, 'atlas.rgba'), atlasBuf);
// Pack atlasMap AFTER all additions (items/UI icons may add textures beyond initial scan).
// Rebuild map ordering issue: atlasMap contains all textures added before or during block/item passes;
// icons added later are already packed at their index. Write current map.
const atlasLines = [];
for (const [k, idx] of atlasMap) atlasLines.push([k, idx % ATLAS_TILES, Math.floor(idx / ATLAS_TILES)].join('\t'));
fs.writeFileSync(path.join(OUT, 'atlas.tsv'), atlasLines.join('\n') + '\n');
log('atlas final', atlasMap.size, 'bytes', atlasBuf.length);

// ---------------------------------------------------------------- Lang files
if (!args.has('--no-lang')) {
  const idx = JSON.parse(fs.readFileSync(path.join(MC_ROOT, 'assets', 'indexes', '34.json'), 'utf8'));
  const langLines = [];
  const LANG_NAMES = { en_us: 'English (US)', zh_cn: '简体中文', zh_tw: '繁體中文', ja_jp: '日本語', ko_kr: '한국어', de_de: 'Deutsch', fr_fr: 'Français', es_es: 'Español', es_mx: 'Español (México)', pt_br: 'Português (Brasil)', pt_pt: 'Português (Portugal)', ru_ru: 'Русский', it_it: 'Italiano', nl_nl: 'Nederlands', pl_pl: 'Polski', tr_tr: 'Türkçe', uk_ua: 'Українська', sv_se: 'Svenska', cs_cz: 'Čeština', hu_hu: 'Magyar', ro_ro: 'Română', bg_bg: 'Български', el_gr: 'Ελληνικά', da_dk: 'Dansk', fi_fi: 'Suomi', nb_no: 'Norsk bokmål', nn_no: 'Norsk nynorsk', ar_sa: 'العربية', he_il: 'עברית', hi_in: 'हिन्दी', th_th: 'ไทย', vi_vn: 'Tiếng Việt', id_id: 'Bahasa Indonesia', ms_my: 'Bahasa Melayu', fil_ph: 'Filipino' };
  for (const name of Object.keys(idx.objects)) {
    const m = name.match(/^minecraft\/lang\/([a-z0-9_]+)\.json$/);
    if (!m) continue;
    const code = m[1];
    const o = idx.objects[name];
    const src = path.join(MC_ROOT, 'assets', 'objects', o.hash.slice(0, 2), o.hash);
    try { fs.copyFileSync(src, path.join(OUT, 'lang', code + '.json')); } catch { continue; }
    langLines.push([code, LANG_NAMES[code] || code].join('\t'));
  }
  // stable order: en_us first, then alphabetical
  langLines.sort((a, b) => (a.startsWith('en_us') ? -1 : b.startsWith('en_us') ? 1 : a.localeCompare(b)));
  fs.writeFileSync(path.join(OUT, 'lang.tsv'), langLines.join('\n') + '\n');
  log('lang files', langLines.length);
}

// ---------------------------------------------------------------- Sounds
if (!args.has('--no-sounds')) {
  const idx = JSON.parse(fs.readFileSync(path.join(MC_ROOT, 'assets', 'indexes', '34.json'), 'utf8'));
  const soundsJson = JSON.parse(fs.readFileSync(path.join(HERE, 'sounds.json'), 'utf8'));
  const objPath = (name) => {
    const o = idx.objects[name]; if (!o) return null;
    return path.join(MC_ROOT, 'assets', 'objects', o.hash.slice(0, 2), o.hash);
  };
  const wantEvents = [];
  for (const [ev, def] of Object.entries(soundsJson)) {
    if (!def || !Array.isArray(def.sounds)) continue;
    const shortEv = mc(ev);
    // Skip a few giant ambience/mob banks to keep asset size sane? keep everything non-music.
    wantEvents.push([shortEv, def]);
  }
  const jobs = new Map(); // wav rel -> ogg object name
  const soundRows = [];
  const musicRows = [];
  const MUSIC_PICK = [/^music\.menu$/, /^music\.creative$/, /^music\.game$/, /^music\.nether\./, /^music\.end$/, /^music\.overworld\./];
  for (const [ev, def] of wantEvents) {
    const isMusic = ev.startsWith('music.') || ev.startsWith('record.');
    for (const s of def.sounds) {
      if (typeof s === 'string') {
        const n = s;
        if (isMusic) {
          if (MUSIC_PICK.some(re => re.test(ev))) {
            const src = objPath('minecraft/sounds/' + n + '.ogg');
            if (src) { const wav = 'sounds/' + n + '.wav'; jobs.set(wav, src); musicRows.push([ev, wav, s.weight ?? 1, def.stream ? 1 : 0].join('\t')); }
          }
        } else {
          const src = objPath('minecraft/sounds/' + n + '.ogg');
          if (src) { const wav = 'sounds/' + n + '.wav'; jobs.set(wav, src); soundRows.push([ev, wav, s.volume ?? def.volume ?? 1, s.pitch ?? 1, s.weight ?? 1].join('\t')); }
        }
      } else if (s && s.name) {
        const n = s.name;
        const type = s.type || 'file';
        if (isMusic) {
          if (MUSIC_PICK.some(re => re.test(ev))) {
            const src = objPath('minecraft/sounds/' + n + '.ogg');
            if (src) { const wav = 'sounds/' + n + '.wav'; jobs.set(wav, src); musicRows.push([ev, wav, s.weight ?? 1, def.stream ? 1 : 0].join('\t')); }
          }
        } else {
          const src = objPath('minecraft/sounds/' + n + '.ogg');
          if (src) { const wav = 'sounds/' + n + '.wav'; jobs.set(wav, src); soundRows.push([ev, wav, s.volume ?? def.volume ?? 1, s.pitch ?? 1, s.weight ?? 1].join('\t')); }
        }
      }
    }
  }
  fs.writeFileSync(path.join(OUT, 'sounds.tsv'), soundRows.join('\n') + '\n');
  fs.writeFileSync(path.join(OUT, 'music.tsv'), musicRows.join('\n') + '\n');
  log('sound events rows', soundRows.length, 'unique wavs', jobs.size, 'music rows', musicRows.length);
  const jobList = [...jobs.entries()].filter(([wav]) => !fs.existsSync(path.join(OUT, wav)));
  log('converting', jobList.length, 'ogg files to wav...');
  let next = 0, done = 0, failed = 0;
  const workers = Math.min(12, Math.max(1, jobList.length));
  const { spawn } = await import('node:child_process');
  const runWorker = async () => {
    while (true) {
      const i = next++; if (i >= jobList.length) return;
      const [wav, src] = jobList[i];
      const dst = path.join(OUT, wav);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const code = await new Promise((resolve) => {
        const p = spawn(FFMPEG, ['-y', '-loglevel', 'error', '-i', src, '-ac', '1', '-ar', '22050', '-sample_fmt', 's16', dst], { stdio: 'ignore' });
        p.on('error', () => resolve(-1));
        p.on('close', (c) => resolve(c ?? -1));
      });
      if (code !== 0) { failed++; try { fs.unlinkSync(dst); } catch {} }
      done++;
      if (done % 400 === 0) log('  sounds', done, '/', jobList.length, 'failed', failed);
    }
  };
  const threads = [];
  for (let w = 0; w < workers; w++) threads.push(runWorker());
  await Promise.all(threads);
  log('sound conversion done, failed', failed);
}

// ---------------------------------------------------------------- meta
fs.writeFileSync(path.join(OUT, 'meta.tsv'), [
  'version\t26.3', 'protocol\t777', 'data_version\t5023', 'resource_pack\t97.1', 'data_pack\t121.0',
  'built_from\t' + MC_ROOT.replace(/\\/g, '/'),
].join('\n') + '\n');
log('done ->', OUT);
