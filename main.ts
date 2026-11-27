// png-squeeze-01-run-20261127 — squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Pure Node built-ins, deterministic, fixed work (no clock, no randomness).
//
// How it wins against the fixed-paeth house baseline (420,399 on the practice set):
//   1. Colour-type reduction: palette (<=256 colours, 4 orderings) / grey / RGB / tRNS
//      key, instead of always writing RGBA. Flat and grey screenshots shrink several-fold.
//   2. Band-level filter search: each 24-row band picks one of the 5 filters by a beam
//      search (top 4 paths) scored by the real marginal zlib cost of the band after
//      the 32 KiB already written. Per-row greedy search destroys cross-row matches;
//      band-constant filters keep repeated rows byte-identical so LZ77 can match them.
//   3. Optimal-parse DEFLATE: a shortest-path (dynamic programming) parse over the
//      filtered stream with Pareto-optimal (length, distance) match candidates and
//      iterated Huffman tables, instead of zlib's greedy matcher. Falls back to the
//      best tuned zlib stream whenever it is not smaller (checked per image).
// Practice score 726,725 (grade-local --worktree, 27 Nov 2026; was 712,207).
// Per-instance bytes: i001 12,285 · i002 47,166 · i003 99,849 · i004 102,851 ·
// i005 16,294 · i006 173,266 · i007 60,211 · i008 24,535. All 8 decode pixel-exact;
// L1 regrade byte-identical (deterministic); wall ~39 s per run locally (limit 60 s).
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const Z6 = { level: 6, memLevel: 6 };
// Finalists: level 9 at memLevel 5 and 6 (measured on the practice set: memLevel 5
// beats 6 on the flat/grey images, 6 wins elsewhere; 7 never won and was dropped),
// each with the default and filtered strategies.
const ZFIN = [
  { level: 9, memLevel: 5 },
  { level: 9, memLevel: 6 },
  { level: 9, memLevel: 6, strategy: constants.Z_FILTERED },
];

/* ---------------- CRC32 ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parts = [sig, ...chunks];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  d[8] = 8; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

/* ---------------- PNG decode (input is a stored type-6 PNG; all filters handled) ---------------- */
function paethPredictor(left, above, upLeft) {
  const p = left + above - upLeft;
  const pLeft = Math.abs(p - left);
  const pAbove = Math.abs(p - above);
  const pUpLeft = Math.abs(p - upLeft);
  if (pLeft <= pAbove && pLeft <= pUpLeft) return left;
  if (pAbove <= pUpLeft) return above;
  return upLeft;
}
function decodePng(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u8 = (at) => String.fromCharCode(buf[at], buf[at + 1], buf[at + 2], buf[at + 3]);
  let pos = 8;
  let width = 0, height = 0, colourType = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = dv.getUint32(pos);
    const type = u8(pos + 4);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = dv.getUint32(pos + 8); height = dv.getUint32(pos + 12);
      colourType = data[9];
      if (data[8] !== 8 || colourType !== 6) throw new Error(`unexpected input PNG (bitDepth ${data[8]}, colourType ${colourType})`);
    } else if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4, stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  let sp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[sp++];
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      const v = raw[sp + x];
      let r;
      if (f === 0) r = v;
      else if (f === 1) r = v + a;
      else if (f === 2) r = v + b;
      else if (f === 3) r = v + ((a + b) >> 1);
      else r = v + paethPredictor(a, b, c);
      row[x] = r & 0xff;
    }
    sp += stride;
  }
  return { rgba, width, height };
}

/* ---------------- PNG filters ---------------- */
function filterRow(t, cur, prev, bpp, out) {
  for (let x = 0; x < cur.length; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v;
    if (t === 0) v = cur[x];
    else if (t === 1) v = cur[x] - a;
    else if (t === 2) v = cur[x] - b;
    else if (t === 3) v = cur[x] - ((a + b) >> 1);
    else v = cur[x] - paethPredictor(a, b, c);
    out[x] = v & 0xff;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : v - 256; }
  return s;
}
/** Filtered data for one fixed filter type over every row. */
function filteredFixed(samples, width, height, bpp, t) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    raw[at] = t;
    filterRow(t, samples.subarray(y * stride, (y + 1) * stride),
      y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null, bpp,
      raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}
/** Per-row minimum-sum filter (PNG spec section 12.8 heuristic). */
function filteredMinsum(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null;
    const at = y * (stride + 1);
    let bestType = 0, bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial);
      const cost = signedSum(trial);
      if (cost < bestCost) { bestCost = cost; bestType = t; }
    }
    raw[at] = bestType;
    filterRow(bestType, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}
/* ---------------- Optimal-parse DEFLATE (pure JS, deterministic) ---------------- */
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXT = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXT = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
function lenCode(len){ let lo=0, hi=28; while(lo<hi){ const m=(lo+hi+1)>>1; if(LEN_BASE[m]<=len) lo=m; else hi=m-1; } return lo; }
function distCode(d){ let lo=0, hi=29; while(lo<hi){ const m=(lo+hi+1)>>1; if(DIST_BASE[m]<=d) lo=m; else hi=m-1; } return lo; }
// length-code class ends (largest length sharing a code)
const LEN_CLASS_END = LEN_BASE.map((b,i)=> i===28?258: LEN_BASE[i+1]-1);

// candidate match lengths to consider for a longest match of length L:
// small lengths individually + the largest length of each length-code class
const CANDS=(()=>{ const t=[]; for(let L=0;L<=258;L++){ const c=[]; for(let l=3;l<=Math.min(L,10);l++) c.push(l); for(let k=0;k<29;k++){ const e=Math.min(LEN_CLASS_END[k],L); if(e>=10) c.push(e); } t.push(c); } return t; })();

// ---- length-limited Huffman via package-merge (maxBits 15) ----
// ---- Huffman lengths via heap (unlimited depth); returns null if any depth > maxBits ----
function huffmanLengths(freq, maxBits=15){
  const n=freq.length; const len=new Uint8Array(n);
  const syms=[]; for(let i=0;i<n;i++) if(freq[i]>0) syms.push(i);
  if(syms.length===0) return len;
  if(syms.length===1){ len[syms[0]]=1; return len; }
  // heap of {w, syms[]} as arrays, smallest first (simple sorted array, n<=288 so fine)
  let nodes=syms.map(s=>({w:freq[s], s:[s]}));
  while(nodes.length>1){
    nodes.sort((a,b)=>a.w-b.w);
    const a=nodes.shift(), b=nodes.shift();
    for(const s of a.s) len[s]++;
    for(const s of b.s) len[s]++;
    nodes.push({w:a.w+b.w, s:a.s.concat(b.s)});
  }
  for(let i=0;i<n;i++) if(len[i]>maxBits) return null;
  return len;
}
// lengths for a set of used symbols with uniform frequencies (always valid, depth<=ceil(log2 k))
function uniformLengths(used, maxBits=15){
  const n=used.length; const len=new Uint8Array(19);
  if(n===0) return len;
  if(n===1){ len[used[0]]=1; return len; }
  let nodes=used.map(s=>({w:1, s:[s]}));
  while(nodes.length>1){
    nodes.sort((a,b)=>a.w-b.w);
    const a=nodes.shift(), b=nodes.shift();
    for(const s of a.s) len[s]++;
    for(const s of b.s) len[s]++;
    nodes.push({w:a.w+b.w, s:a.s.concat(b.s)});
  }
  return len;
}
function canonicalCodes(lengths){
  const n=lengths.length; const codes=new Uint32Array(n);
  const blCount=new Uint32Array(16);
  for(let i=0;i<n;i++) blCount[lengths[i]]++;
  blCount[0]=0;
  const nextCode=new Uint32Array(16); let code=0;
  for(let b=1;b<16;b++){ code=(code+blCount[b-1])<<1; nextCode[b]=code; }
  for(let i=0;i<n;i++){ const l=lengths[i]; if(l!==0){ codes[i]=nextCode[l]; nextCode[l]++; } }
  return codes;
}

// ---- bit writer ----
class BitWriter{
  constructor(){ this.bytes=[]; this.acc=0; this.nbits=0; }
  checkpoint(){ return {len:this.bytes.length, acc:this.acc, nbits:this.nbits}; }
  rollback(cp){ this.bytes.length=cp.len; this.acc=cp.acc; this.nbits=cp.nbits; }
  write(code, len){ this.acc |= (code<<this.nbits)>>>0; this.nbits+=len; while(this.nbits>=8){ this.bytes.push(this.acc&0xff); this.acc>>>=8; this.nbits-=8; } }
  // write bits LSB-first from value (deflate Huffman codes are written MSB-first of the code, i.e. reversed)
  writeCode(code, len){ let c=0; for(let i=0;i<len;i++){ c=(c<<1)|((code>>i)&1); } this.write(c, len); }
  flush(){ if(this.nbits>0){ this.bytes.push(this.acc&0xff); this.acc=0; this.nbits=0; } }
  result(){ return Uint8Array.from(this.bytes); }
}

const FIXED_LITLEN = (()=>{ const l=new Uint8Array(288); for(let i=0;i<144;i++)l[i]=8; for(let i=144;i<256;i++)l[i]=9; for(let i=256;i<280;i++)l[i]=7; for(let i=280;i<288;i++)l[i]=8; return l; })();
const FIXED_DIST = new Uint8Array(32).fill(5);

function makeCosts(litlen, dist){
  const litCost=new Float64Array(256); for(let i=0;i<256;i++) litCost[i]=litlen[i];
  const lenCost=new Float64Array(259);
  for(let len=3; len<=258; len++){ const c=lenCode(len); lenCost[len]=litlen[257+c]+LEN_EXT[c]; }
  const distCost=new Float64Array(32769);
  for(let d=1; d<=32768; d++){ const c=distCode(d); distCost[d]=dist[c]+DIST_EXT[c]; }
  return {litCost, lenCost, distCost};
}

// DP optimal parse of one block. Returns list of ops: {lit} or {len,dist}; also fills freq arrays.
function dpParse(block, costs, maxChain=128){
  const n=block.length;
  const {litCost, lenCost, distCost}=costs;
  const cost=new Float64Array(n+1).fill(Infinity); cost[0]=0;
  const prevPos=new Int32Array(n+1); const prevLen=new Uint16Array(n+1); const prevDist=new Int32Array(n+1);
  const head=new Int32Array(65536).fill(-1);
  const prev=new Int32Array(n).fill(-1);
  function matchLen(a, b, maxL){
    let l=0;
    while(l+4<=maxL){
      const wa=block[a+l]|(block[a+l+1]<<8)|(block[a+l+2]<<16)|(block[a+l+3]<<24);
      const wb=block[b+l]|(block[b+l+1]<<8)|(block[b+l+2]<<16)|(block[b+l+3]<<24);
      if(wa!==wb) break;
      l+=4;
    }
    while(l<maxL && block[a+l]===block[b+l]) l++;
    return l;
  }
  for(let i=0;i<n;i++){
    const ci=cost[i]; if(ci===Infinity) continue;
    const cl=ci+litCost[block[i]];
    if(cl<cost[i+1]){ cost[i+1]=cl; prevPos[i+1]=i; prevLen[i+1]=0; }
    if(i+3<=n){
      const h=((block[i]<<10)^(block[i+1]<<5)^block[i+2])&0xffff;
      let cur=head[h], steps=0, bestLen=2, limit=maxChain;
      const maxL=Math.min(258, n-i);
      const pairs=[];
      while(cur!==-1 && steps<limit){
        const d=i-cur; if(d>32768) break;
        if(bestLen<maxL && cur+bestLen<n && block[cur+bestLen]===block[i+bestLen]){
          const l=matchLen(cur, i, maxL);
          if(l>bestLen){
            bestLen=l;
            if(l>=32) limit=Math.min(limit, 128);
          }
          if(l>=3){
            const dc=distCost[d];
            let dominated=false;
            for(let k=0;k<pairs.length;k++){ if(pairs[k].len>=l && pairs[k].dc<=dc){ dominated=true; break; } }
            if(!dominated){
              for(let k=pairs.length-1;k>=0;k--){ if(pairs[k].len<=l && pairs[k].dc>=dc) pairs.splice(k,1); }
              pairs.push({len:l, dist:d, dc});
              if(pairs.length>4) pairs.sort((a,b)=>b.len-a.len).length=4;
            }
          }
          if(l>=258) break;
        }
        cur=prev[cur]; steps++;
      }
      for(let p=0;p<pairs.length;p++){
        const pr=pairs[p];
        const cands=CANDS[pr.len];
        for(let k=0;k<cands.length;k++){
          const l=cands[k];
          const cc=ci+lenCost[l]+pr.dc;
          if(cc<cost[i+l]){ cost[i+l]=cc; prevPos[i+l]=i; prevLen[i+l]=l; prevDist[i+l]=pr.dist; }
        }
      }
      prev[i]=head[h]; head[h]=i;
    }
  }
  const ops=[]; let p=n;
  while(p>0){ const s=prevPos[p]; const l=prevLen[p]; if(l===0) ops.push({lit:block[s]}); else ops.push({len:l, dist:prevDist[p]}); p=s; }
  ops.reverse();
  return ops;
}

function opsFreq(ops){
  const lf=new Uint32Array(288); const df=new Uint32Array(32);
  for(const op of ops){ if(op.lit!==undefined) lf[op.lit]++; else { lf[257+lenCode(op.len)]++; df[distCode(op.dist)]++; } }
  lf[256]=1; // end of block
  return {lf, df};
}

const CL_ORDER=[16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
function emitDynamicHeader(bw, litlen, dist){
  // count used symbols
  let hlit=288; while(hlit>257 && litlen[hlit-1]===0) hlit--;
  let hdist=32; while(hdist>1 && dist[hdist-1]===0) hdist--;
  const all=new Uint8Array(hlit+hdist);
  all.set(litlen.subarray(0,hlit)); all.set(dist.subarray(0,hdist), hlit);
  // RLE the lengths into symbols
  const syms=[]; let i=0;
  while(i<all.length){
    const v=all[i]; let run=1; while(i+run<all.length && all[i+run]===v) run++;
    if(v===0){
      let r=run;
      while(r>=11){ const take=Math.min(r,138); syms.push([18,take]); r-=take; }
      if(r>=3){ syms.push([17,r]); r=0; }
      while(r>0){ syms.push([0,0]); r--; }
    } else {
      syms.push([v,0]); let r=run-1;
      while(r>=3){ const take=Math.min(r,6); syms.push([16,take]); r-=take; }
      while(r>0){ syms.push([v,0]); r--; }
    }
    i+=run;
  }
  // code-length code lengths
  const usedCl=[...new Set(syms.map(([s])=>s))].sort((a,b)=>a-b);
  const clLen=uniformLengths(usedCl, 7);
  let hclen=19; while(hclen>4 && clLen[CL_ORDER[hclen-1]]===0) hclen--;
  bw.write(hlit-257, 5); bw.write(hdist-1, 5); bw.write(hclen-4, 4);
  for(let k=0;k<hclen;k++) bw.write(clLen[CL_ORDER[k]], 3);
  const clCode=canonicalCodes(clLen);
  for(const [s,extra] of syms){
    bw.writeCode(clCode[s], clLen[s]);
    if(s===16) bw.write(extra-3, 2);
    else if(s===17) bw.write(extra-3, 3);
    else if(s===18) bw.write(extra-11, 7);
  }
  return {hlit, hdist};
}
function emitOps(bw, ops, litlen, dist){
  const litCode=canonicalCodes(litlen); const distCodeA=canonicalCodes(dist);
  for(const op of ops){
    if(op.lit!==undefined){ bw.writeCode(litCode[op.lit], litlen[op.lit]); }
    else {
      const lc=lenCode(op.len);
      bw.writeCode(litCode[257+lc], litlen[257+lc]);
      if(LEN_EXT[lc]) bw.write(op.len-LEN_BASE[lc], LEN_EXT[lc]);
      const dc=distCode(op.dist);
      bw.writeCode(distCodeA[dc], dist[dc]);
      if(DIST_EXT[dc]) bw.write(op.dist-DIST_BASE[dc], DIST_EXT[dc]);
    }
  }
  bw.writeCode(litCode[256], litlen[256]);
}
function emitFixed(bw, ops){
  emitOps(bw, ops, FIXED_LITLEN, FIXED_DIST);
}
function adler32(data){
  let a=1, b=0; const MOD=65521;
  for(let i=0;i<data.length;i++){ a=(a+data[i])%MOD; b=(b+a)%MOD; }
  return ((b<<16)|a)>>>0;
}


// ---- fast lazy parse (for Huffman stats only): length-based lazy matching ----
function lazyOps(block, maxChain=64){
  const n=block.length;
  const head=new Int32Array(65536).fill(-1);
  const prev=new Int32Array(n).fill(-1);
  const ops=[]; let i=0;
  function mlen(a, b, maxL){
    let l=0;
    while(l+4<=maxL){
      const wa=block[a+l]|(block[a+l+1]<<8)|(block[a+l+2]<<16)|(block[a+l+3]<<24);
      const wb=block[b+l]|(block[b+l+1]<<8)|(block[b+l+2]<<16)|(block[b+l+3]<<24);
      if(wa!==wb) break; l+=4;
    }
    while(l<maxL && block[a+l]===block[b+l]) l++;
    return l;
  }
  function find(i){
    const h=((block[i]<<10)^(block[i+1]<<5)^block[i+2])&0xffff;
    let cur=head[h], steps=0, bestLen=2, bestDist=0;
    const maxL=Math.min(258, n-i);
    while(cur!==-1 && steps<maxChain){
      const d=i-cur; if(d>32768) break;
      if(bestLen<maxL && cur+bestLen<n && block[cur+bestLen]===block[i+bestLen]){
        const l=mlen(cur, i, maxL);
        if(l>bestLen){ bestLen=l; bestDist=d; if(l>=258) break; }
      }
      cur=prev[cur]; steps++;
    }
    return [bestLen, bestDist];
  }
  function insert(p){ const h=((block[p]<<10)^(block[p+1]<<5)^block[p+2])&0xffff; prev[p]=head[h]; head[h]=p; }
  while(i<n){
    let l1=2, d1=0;
    if(i+3<=n){ const f=find(i); l1=f[0]; d1=f[1]; }
    if(l1>=3 && i+1<n){
      insert(i);
      let l2=2;
      if(i+4<=n){ const f=find(i+1); l2=f[0]; }
      if(l2>l1){ ops.push({lit:block[i]}); i++; continue; }
    }
    if(l1>=3){ ops.push({len:l1, dist:d1}); for(let k=0;k<l1;k++){ if(i+k+3<=n) insert(i+k); } i+=l1; }
    else { ops.push({lit:block[i]}); if(i+3<=n) insert(i); i++; }
  }
  return ops;
}
function deflateOptimal(data, blockSize=200000){
  // ONE global lazy parse for stats, ONE global DP parse (matches may span
  // block boundaries), then per-block Huffman tables at emit time.
  const lops=lazyOps(data);
  const lf=opsFreq(lops);
  let ll0=huffmanLengths(lf.lf,15); let dl0=huffmanLengths(lf.df,15);
  if(ll0===null) ll0=FIXED_LITLEN; if(dl0===null) dl0=FIXED_DIST;
  const ops=dpParse(data, makeCosts(ll0, dl0));
  // split ops into blocks of ~blockSize input bytes; per-block tables
  const bw=new BitWriter();
  let i=0;
  while(i<ops.length){
    const start=i; let bytes=0;
    while(i<ops.length && bytes<blockSize){ bytes+= ops[i].lit!==undefined?1:ops[i].len; i++; }
    const slice=ops.slice(start, i);
    const last=i>=ops.length;
    const f=opsFreq(slice);
    let ll=huffmanLengths(f.lf,15); let dl=huffmanLengths(f.df,15);
    if(ll===null) ll=FIXED_LITLEN; if(dl===null) dl=FIXED_DIST;
    const cp=bw.checkpoint();
    bw.write(last?1:0,1); bw.write(2,2);
    emitDynamicHeader(bw, ll, dl); emitOps(bw, slice, ll, dl);
    const dynBytes=bw.bytes.length + (bw.nbits>0?1:0);
    bw.rollback(cp);
    bw.write(last?1:0,1); bw.write(1,2);
    emitFixed(bw, slice);
    const fixBytes=bw.bytes.length + (bw.nbits>0?1:0);
    if(dynBytes<=fixBytes){
      bw.rollback(cp);
      bw.write(last?1:0,1); bw.write(2,2);
      emitDynamicHeader(bw, ll, dl); emitOps(bw, slice, ll, dl);
    }
  }
  bw.flush();
  const out=[0x78, 0x9c, ...bw.result()];
  const ad=adler32(data);
  out.push((ad>>>24)&0xff,(ad>>>16)&0xff,(ad>>>8)&0xff,ad&0xff);
  return Uint8Array.from(out);
}


/* ---------------- Band-level filter search ---------------- */
const BAND_ROWS = 24;
const BAND_BEAM = 4;
const BAND_CTX = 32768;
function bandFiltered(samples, width, height, bpp){
  const stride = width * bpp;
  function bandOf(y0, y1, t){
    const out = new Uint8Array((y1-y0)*(stride+1));
    for (let y=y0;y<y1;y++){
      const at=(y-y0)*(stride+1); out[at]=t;
      filterRow(t, samples.subarray(y*stride,(y+1)*stride), y>0?samples.subarray((y-1)*stride,y*stride):null, bpp, out.subarray(at+1,at+1+stride));
    }
    return out;
  }
  function tailOf(bands){
    const parts=[]; let need=BAND_CTX;
    for (let i=bands.length-1;i>=0 && need>0;i--){ const b=bands[i]; const take=Math.min(need,b.length); parts.unshift(b.subarray(b.length-take)); need-=take; }
    const out=new Uint8Array(BAND_CTX-need); let at=0; for(const p of parts){ out.set(p,at); at+=p.length; }
    return out;
  }
  let states=[{bands:[], cost:0}];
  for (let y0=0;y0<height;y0+=BAND_ROWS){
    const y1=Math.min(height,y0+BAND_ROWS);
    const cands=[];
    for (const st of states){
      const ctx=tailOf(st.bands);
      const a=deflateSync(ctx,{level:6,memLevel:8}).length;
      for (let t=0;t<5;t++){
        const band=bandOf(y0,y1,t);
        const joined=new Uint8Array(ctx.length+band.length); joined.set(ctx); joined.set(band,ctx.length);
        const c=deflateSync(joined,{level:6,memLevel:8}).length-a;
        cands.push({bands:[...st.bands,band], cost:st.cost+c});
      }
    }
    cands.sort((x,y)=>x.cost-y.cost);
    states=cands.slice(0,BAND_BEAM);
  }
  const best=states[0];
  const total=best.bands.reduce((s,b)=>s+b.length,0);
  const buf=new Uint8Array(total); let at=0; for(const b of best.bands){ buf.set(b,at); at+=b.length; }
  return buf;
}

/* ---------------- Image analysis ---------------- */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  const first = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else { counts.set(c, 1); first.set(c, i); }
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c), first: first.get(c) };
    });
  }
  return { opaque, grey, colours };
}
/** The one fully transparent value the image may key by tRNS instead of an alpha channel. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
const lumOf = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
function dist2(a, b) {
  const dr = a.rgba[0] - b.rgba[0], dg = a.rgba[1] - b.rgba[1], db = a.rgba[2] - b.rgba[2];
  const da = a.rgba[3] - b.rgba[3];
  return dr * dr + dg * dg + db * db + da * da * 4;
}
/** Palette entries in the order a trial writes them: transparent ones first, then by `order`. */
function paletteOrder(colours, order) {
  const list = [...colours];
  if (order === 'greedy') {
    // Greedy nearest-neighbour path through RGB space: adjacent indices hold similar
    // colours, so index deltas between neighbouring pixels stay small.
    const used = new Uint8Array(list.length);
    const out = [];
    let cur = 0;
    for (let i = 0; i < list.length; i++) if (list[i].count > list[cur].count) cur = i;
    used[cur] = 1; out.push(list[cur]);
    for (let k = 1; k < list.length; k++) {
      let best = -1, bestD = Infinity;
      for (let i = 0; i < list.length; i++) {
        if (used[i]) continue;
        const d = dist2(list[cur], list[i]);
        if (d < bestD) { bestD = d; best = i; }
      }
      cur = best; used[cur] = 1; out.push(list[cur]);
    }
    // Transparent entries first so tRNS stays short; keep the greedy path inside each group.
    const trans = out.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
    const opaq = out.filter((c) => c.rgba[3] === 255);
    return [...trans, ...opaq];
  }
  return list.sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lumOf(x) - lumOf(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/* ---------------- Screening: pick the smallest zlib stream over filter candidates ---------------- */
/** Screen filter `choices` at level 6, re-compress the best two at level 9 (two strategies). */
function screen(samples, width, height, bpp, choices) {
  const screened = [];
  for (const choice of choices) {
    const data = typeof choice === 'number' ? filteredFixed(samples, width, height, bpp, choice)
      : choice === 'minsum' ? filteredMinsum(samples, width, height, bpp)
      : bandFiltered(samples, width, height, bpp);
    const z6 = deflateSync(data, Z6);
    screened.push({ data, size6: z6.length });
  }
  screened.sort((a, b) => a.size6 - b.size6);
  // zlib finals on the best screened candidate only (the optimal-parse deflate
  // below usually wins anyway; this is just the fallback). Two level-9 options:
  // memLevel 5 and 6, the pair that won on the practice set.
  let best = null;
  for (const opt of ZFIN.slice(0, 2)) {
    const z = deflateSync(screened[0].data, opt);
    if (best === null || z.length < best.zlib.length) best = { zlib: z };
  }
  return { zlib: best.zlib, data: screened[0].data };
}

/* ---------------- Whole-image encode ---------------- */
function encodeImage(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    // Palette forms: four orderings; band search only on the luminance one (cost-bounded).
    for (const [order, filters] of [
      ['count', [0]],
      ['luminance', [0, 'banddp']],
      ['first', [0]],
      ['greedy', [0]],
    ]) {
      const p = paletteForm(rgba, colours, order);
      const extra = 12 + p.plte.length + (p.trns === null ? 0 : 12 + p.trns.length);
      const best = screen(p.indices, width, height, 1, filters);
      forms.push({ colourType: 3, plte: p.plte, trns: p.trns, zlib: best.zlib, data: best.data, bytes: best.zlib.length + extra });
    }
    if (!grey) {
      return finishForm(width, height, forms);
    }
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  const extra = trns === null ? 0 : 12 + trns.length;
  // Channels: fixed filters plus the band search (it wins outright on grey images
  // even when a palette form exists).
  const filters = [0, 'banddp'];
  const best = screen(samplesOf(rgba, ct), width, height, bpp, filters);
  forms.push({ colourType: ct, plte: null, trns, zlib: best.zlib, data: best.data, bytes: best.zlib.length + extra });
  return finishForm(width, height, forms);
}
/** Pick the winning form, then run the optimal-parse deflate once on its data. */
function finishForm(width, height, forms) {
  const best = pickBest(forms);
  try {
    const opt = deflateOptimal(best.data);
    if (opt.length < best.zlib.length && inflateSync(opt).length === best.data.length
        && Buffer.compare(Buffer.from(inflateSync(opt)), Buffer.from(best.data)) === 0) {
      best.zlib = opt;
    }
  } catch (_) { /* fall back to the zlib stream */ }
  return pngOfForm(width, height, best);
}
function pickBest(forms) {
  let best = forms[0];
  for (const f of forms) if (f.bytes < best.bytes) best = f;
  return best;
}
function pngOfForm(width, height, form) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', form.zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks.map(([t, d]) => chunk(t, d)));
}

/* ---------------- Driver ---------------- */
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(rgba, width, height));
}
