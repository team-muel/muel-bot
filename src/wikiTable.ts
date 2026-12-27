import { deflateSync } from 'node:zlib';

export type WikiTablePreview={rows:string[][];totalRows:number;};
export const MAX_TABLE_ROWS=3, MAX_TABLE_COLS=3, MAX_CELL_CHARS=28;
const safeCell=(raw:string):string|null=>{
  // Preserve meaningful comparison/punctuation. If a cell contains a glyph we
  // cannot faithfully represent, omit the entire row rather than changing facts.
  if(/[\p{Cf}]/u.test(raw))return null;
  const s=raw.replace(/\s+/g,' ').trim();
  return /^[가-힣A-Za-z0-9 .,\-/:()·%+=]+$/u.test(s)?s:null;
};
const decode=(s:string)=>s.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[0-9a-fA-F]{1,6});/g,x=>{
  const map:Record<string,string>={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'",'&nbsp;':' '};
  if(map[x])return map[x]; const n=x.startsWith('&#x')?parseInt(x.slice(3,-1),16):parseInt(x.slice(2,-1),10);
  return n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)?String.fromCodePoint(n):'';
});
/** Extract only small, simple factual rows. Never interpret HTML/CSS, images,
 * spans, merged cells, nested tables or arbitrary URLs as executable content. */
export function previewWikiTable(html:string):WikiTablePreview|null{
  if(Buffer.byteLength(html,'utf8')>256*1024)return null;
  let depth=0, blocked:string[]=[], complex=false, rows:string[][]=[], row:string[]|null=null, cell:string|null=null, invalid=false, rowHasData=false;
  const blockedTags=new Set(['script','style','template','svg','math','iframe','object','noscript','sup','ul','ol','dl','figure']);
  const inlineTags=new Set(['a','span','b','strong','i','em','small','br','code','abbr','cite','mark','img']);
  const finalize=():WikiTablePreview|null=>{
    if(complex)return null;
    const width=rows[0]?.length;
    if(!width||width<2||width>MAX_TABLE_COLS)return null;
    const same=rows.filter(x=>x.length===width);
    if(same.length<2)return null;
    const count=Math.min(MAX_TABLE_ROWS,Math.max(1,Math.floor(same.length/2)));
    return {rows:same.slice(0,count),totalRows:same.length};
  };
  // Remove comments using a monotonic scanner (avoid regex backtracking and
  // never treat commented-out rows as visible facts). Unclosed comments are excluded.
  let visible='',offset=0;
  for(;;){
    const start=html.indexOf('<!--',offset);
    if(start<0){visible+=html.slice(offset);break;}
    visible+=html.slice(offset,start);
    const end=html.indexOf('-->',start+4);
    if(end<0)break;
    offset=end+3;
  }
  for(const token of visible.match(/<[^<>]*>|[^<>]+|[<>]/g)??[]){
    if(!token.startsWith('<')){
      if(depth===1&&cell!==null&&!blocked.length&&!invalid){cell+=decode(token);if(cell.length>160)invalid=true;}
      continue;
    }
    if(token.startsWith('<!--'))continue;
    const m=/^<\s*(\/?)([a-z][a-z0-9-]*)(?:\s|\/?>)/i.exec(token);
    if(!m){if(cell!==null)invalid=true;continue;}
    const close=!!m[1], name=m[2].toLowerCase();
    const hidden=/\shidden(?:\s|=|\/?>)|aria-hidden\s*=\s*['"]true['"]|display\s*:\s*none|visibility\s*:\s*hidden/i.test(token);
    if(hidden)return null; // cannot establish surrounding/computed visibility
    // Exclude even a table-looking string inside blocked markup.
    if(blockedTags.has(name)){
      if(close){if(blocked.at(-1)===name)blocked.pop();else if(cell!==null)invalid=true;}
      else if(!token.endsWith('/>'))blocked.push(name);
      if(cell!==null)invalid=true;
      continue;
    }
    if(blocked.length)continue;
    if(name==='table'){
      if(!close){if(depth++===0){complex=false;rows=[];row=null;cell=null;invalid=false;}else complex=true;}
      else if(depth>0&&--depth===0){const preview=finalize();if(preview)return preview;}
      continue;
    }
    if(depth!==1||complex)continue;
    if(name==='tr'){
      if(close){if(row&&rowHasData&&!invalid&&cell===null&&row.length>=2&&row.length<=MAX_TABLE_COLS&&rows.length<100)rows.push(row);row=null;cell=null;}
      else {row=[];cell=null;invalid=false;rowHasData=false;}
      continue;
    }
    if(name==='td'||name==='th'){
      if(!row)continue;
      if(close){
        if(cell===null){invalid=true;continue;}
        const value=safeCell(cell);
        if(!value||[...value].length>MAX_CELL_CHARS||/https?|www\.|discord\.gg|(?:[a-z0-9-]+\.)+[a-z]{2,}|[/\\]{2}/i.test(value)||row.length>=MAX_TABLE_COLS)invalid=true;
        row.push(value??'');cell=null;
      }else{
        if(cell!==null||/\s(?:rowspan|colspan)\s*=/i.test(token))invalid=true;
        if(name==='td')rowHasData=true;
        cell='';
      }
      continue;
    }
    if(cell!==null){
      if(!inlineTags.has(name))invalid=true;
      if(!close&&name==='br')cell+=' · ';
    }
  }
  return null;
}

// Original, dependency-free bitmap font. Hangul syllables are composed from
// consonant/vowel shapes. Other unsupported glyphs become a square; the card
// retains exact accessible text for all displayed cells.
const patterns:Record<string,string>={
'ㄱ':'11111/00001/00001/00001/00001','ㄴ':'10000/10000/10000/10000/11111','ㄷ':'11111/10000/10000/10000/11111','ㄹ':'11111/00001/11111/10000/11111','ㅁ':'11111/10001/10001/10001/11111','ㅂ':'10001/10001/11111/10001/11111','ㅅ':'00100/00100/01010/01010/10001','ㅇ':'01110/10001/10001/10001/01110','ㅈ':'11111/00100/00100/01010/10001','ㅊ':'00100/11111/00100/01010/10001','ㅋ':'11111/00001/11111/00001/00001','ㅌ':'11111/10000/11111/10000/11111','ㅍ':'11111/01010/01010/01010/11111','ㅎ':'00100/11111/01110/10001/01110',
'ㅏ':'00100/00100/00111/00100/00100','ㅑ':'00100/00111/00100/00111/00100','ㅓ':'00100/00100/11100/00100/00100','ㅕ':'00100/11100/00100/11100/00100','ㅣ':'00100/00100/00100/00100/00100','ㅐ':'01001/01001/01111/01001/01001','ㅒ':'01001/01111/01001/01111/01001','ㅔ':'01001/01001/11001/01001/01001','ㅖ':'01001/11001/01001/11001/01001',
'ㅗ':'00100/00100/00100/11111/00000','ㅛ':'01010/01010/01010/11111/00000','ㅜ':'00000/11111/00100/00100/00100','ㅠ':'00000/11111/01010/01010/01010','ㅡ':'00000/00000/11111/00000/00000',
'A':'01110/10001/10001/11111/10001/10001/10001','B':'11110/10001/10001/11110/10001/10001/11110','C':'01111/10000/10000/10000/10000/10000/01111','D':'11110/10001/10001/10001/10001/10001/11110','E':'11111/10000/10000/11110/10000/10000/11111','F':'11111/10000/10000/11110/10000/10000/10000','G':'01111/10000/10000/10111/10001/10001/01111','H':'10001/10001/10001/11111/10001/10001/10001','I':'11111/00100/00100/00100/00100/00100/11111','J':'00111/00010/00010/00010/10010/10010/01100','K':'10001/10010/10100/11000/10100/10010/10001','L':'10000/10000/10000/10000/10000/10000/11111','M':'10001/11011/10101/10101/10001/10001/10001','N':'10001/11001/10101/10011/10001/10001/10001','O':'01110/10001/10001/10001/10001/10001/01110','P':'11110/10001/10001/11110/10000/10000/10000','Q':'01110/10001/10001/10001/10101/10010/01101','R':'11110/10001/10001/11110/10100/10010/10001','S':'01111/10000/10000/01110/00001/00001/11110','T':'11111/00100/00100/00100/00100/00100/00100','U':'10001/10001/10001/10001/10001/10001/01110','V':'10001/10001/10001/10001/10001/01010/00100','W':'10001/10001/10001/10101/10101/11011/10001','X':'10001/10001/01010/00100/01010/10001/10001','Y':'10001/10001/01010/00100/00100/00100/00100','Z':'11111/00001/00010/00100/01000/10000/11111',
'0':'01110/10001/10011/10101/11001/10001/01110','1':'00100/01100/00100/00100/00100/00100/01110','2':'01110/10001/00001/00110/01000/10000/11111','3':'11110/00001/00001/01110/00001/00001/11110','4':'00010/00110/01010/10010/11111/00010/00010','5':'11111/10000/10000/11110/00001/00001/11110','6':'01110/10000/10000/11110/10001/10001/01110','7':'11111/00001/00010/00100/01000/01000/01000','8':'01110/10001/10001/01110/10001/10001/01110','9':'01110/10001/10001/01111/00001/00001/01110',
'.':'00000/00000/00000/00000/00000/00100/00100',',':'00000/00000/00000/00000/00100/00100/01000','-':'00000/00000/00000/11111/00000/00000/00000','/':'00001/00001/00010/00100/01000/10000/10000',':':'00000/00100/00100/00000/00100/00100/00000','(':'00010/00100/01000/01000/01000/00100/00010',')':'01000/00100/00010/00010/00010/00100/01000','·':'00000/00000/00100/00100/00000/00000/00000','%':'10001/00001/00010/00100/01000/10000/10001','+':'00000/00100/00100/11111/00100/00100/00000','=':'00000/00000/11111/00000/11111/00000/00000','□':'11111/10001/10001/10001/10001/10001/11111',
};
const initials=[...'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ'];
const vowels=[...'ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ'];
const finals=['',...'ㄱㄲㄳㄴㄵㄶㄷㄹㄺㄻㄼㄽㄾㄿㅀㅁㅂㅄㅅㅆㅇㅈㅊㅋㅌㅍㅎ'];
const combos:Record<string,string>={'ㄲ':'ㄱㄱ','ㄸ':'ㄷㄷ','ㅃ':'ㅂㅂ','ㅆ':'ㅅㅅ','ㅉ':'ㅈㅈ','ㄳ':'ㄱㅅ','ㄵ':'ㄴㅈ','ㄶ':'ㄴㅎ','ㄺ':'ㄹㄱ','ㄻ':'ㄹㅁ','ㄼ':'ㄹㅂ','ㄽ':'ㄹㅅ','ㄾ':'ㄹㅌ','ㄿ':'ㄹㅍ','ㅀ':'ㄹㅎ','ㅄ':'ㅂㅅ','ㅘ':'ㅗㅏ','ㅙ':'ㅗㅐ','ㅚ':'ㅗㅣ','ㅝ':'ㅜㅓ','ㅞ':'ㅜㅔ','ㅟ':'ㅜㅣ','ㅢ':'ㅡㅣ'};
type Draw=(x:number,y:number,w:number,h:number)=>void;
function pattern(ch:string,x:number,y:number,w:number,h:number,draw:Draw){
  const combo=combos[ch]; if(combo){const half=Math.floor(w/2);pattern(combo[0],x,y,half-1,h,draw);pattern(combo[1],x+half,y,w-half,h,draw);return;}
  const rows=(patterns[ch]??patterns['□']).split('/');
  for(let i=0;i<rows.length;i++)for(let j=0;j<5;j++)if(rows[i][j]==='1'){
    const px=x+Math.floor(j*w/5),py=y+Math.floor(i*h/rows.length);
    draw(px,py,Math.max(1,Math.floor((j+1)*w/5)-Math.floor(j*w/5)),Math.max(1,Math.floor((i+1)*h/rows.length)-Math.floor(i*h/rows.length)));
  }
}
function glyph(ch:string,x:number,y:number,draw:Draw){
  const n=ch.codePointAt(0)!-0xac00;
  if(n>=0&&n<11172){
    const a=initials[Math.floor(n/588)],v=vowels[Math.floor(n%588/28)],f=finals[n%28],h=f?15:22;
    if('ㅗㅛㅜㅠㅡ'.includes(v)){pattern(a,x+4,y+1,15,Math.floor(h/2)-1,draw);pattern(v,x+3,y+Math.floor(h/2)+1,17,Math.floor(h/2)-1,draw);}
    else if(combos[v]){pattern(a,x+1,y+1,11,Math.floor(h/2),draw);pattern(combos[v][0],x+1,y+Math.floor(h/2)+1,11,Math.floor(h/2)-1,draw);pattern(combos[v][1],x+14,y+1,8,h-1,draw);}
    else{pattern(a,x+1,y+2,11,h-3,draw);pattern(v,x+13,y+1,9,h-1,draw);}
    if(f)pattern(f,x+4,y+17,16,7,draw);return;
  }
  if(ch===' ')return;
  const ascii=ch.normalize('NFKD').replace(/\p{M}/gu,'').toUpperCase();
  pattern(ascii.length===1?ascii:'□',x+4,y+4,15,17,draw);
}
const crc=(b:Buffer)=>{let c=0xffffffff;for(const v of b){c^=v;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);}return (c^0xffffffff)>>>0;};
function chunk(name:string,data:Buffer){const n=Buffer.from(name),len=Buffer.alloc(4),sum=Buffer.alloc(4);len.writeUInt32BE(data.length);sum.writeUInt32BE(crc(Buffer.concat([n,data])));return Buffer.concat([len,n,data,sum]);}
export function wikiTableAlt(table:WikiTablePreview){return table.rows.map(row=>row.join(' | ')).join('\n');}
/** PNG RGB, fixed width, no system fonts, external assets or browser execution. */
export function renderWikiTable(table:WikiTablePreview,revision:number):Buffer|null{
  if(!Number.isSafeInteger(revision)||revision<=0||!table.rows.length||table.rows.length>MAX_TABLE_ROWS)return null;
  const cols=table.rows[0].length;
  if(cols<2||cols>MAX_TABLE_COLS||table.rows.some(r=>r.length!==cols||r.some(c=>[...c].length>MAX_CELL_CHARS)))return null;
  const width=1248, height=110+table.rows.length*104, pixels=Buffer.alloc(width*height*3,250);
  const rect=(x:number,y:number,w:number,h:number,color:number[])=>{for(let j=Math.max(0,y);j<Math.min(height,y+h);j++)for(let i=Math.max(0,x);i<Math.min(width,x+w);i++){const off=(j*width+i)*3;pixels[off]=color[0];pixels[off+1]=color[1];pixels[off+2]=color[2];}};
  const text=(s:string,x:number,y:number,max:number,color:number[])=>{let cx=x,cy=y,n=0;for(const ch of [...s].slice(0,max*2)){if(n++===max){cx=x;cy+=29;}glyph(ch,cx,cy,(a,b,w,h)=>rect(a,b,w,h,color));cx+=26;}};
  rect(0,0,width,76,[27,36,52]);text('WIKIPEDIA · TABLE EXCERPT',24,12,42,[255,255,255]);
  text('REV '+revision+' / CC BY-SA 4.0',24,40,42,[218,228,242]);
  const colWidth=Math.floor((width-48)/cols);
  table.rows.forEach((row,r)=>{const y=78+r*104;rect(16,y,width-32,100,r%2?[228,234,242]:[239,243,248]);
    row.forEach((cell,c)=>{if(c)rect(24+c*colWidth,y,2,100,[178,188,202]);
      const limit=Math.floor((colWidth-24)/26);text(cell,32+c*colWidth,y+20,limit,[28,37,54]);});});
  const data=Buffer.alloc((width*3+1)*height);for(let y=0;y<height;y++)pixels.copy(data,y*(width*3+1)+1,y*width*3,(y+1)*width*3);
  const hdr=Buffer.alloc(13);hdr.writeUInt32BE(width,0);hdr.writeUInt32BE(height,4);hdr[8]=8;hdr[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',hdr),chunk('IDAT',deflateSync(data)),chunk('IEND',Buffer.alloc(0))]);
}
