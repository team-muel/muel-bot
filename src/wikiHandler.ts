import { renderWikiTable, wikiTableAlt } from './wikiTable.js';
import { CollapsibleBuilder, CollapsibleItemBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags,
  SlashCommandBuilder, StringSelectMenuBuilder, TextDisplayBuilder, AttachmentBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder,
  type ButtonInteraction, type ChatInputCommandInteraction, type StringSelectMenuInteraction, type InteractionReplyOptions,
} from 'discord.js';
import { addSeparator, setContainerTone } from './rendering/discordComponentsV2.js';
import { deliverWikiLayout, homeLayoutMode, measureLayout } from './rendering/homeLayout.js';
import { WIKI_COMMAND,WIKI_SOURCE,WIKI_TITLE,WIKI_PREFIX, PAGE_SIZE, LICENSE_URL,
  WikiSessions, type WikiSession, type WikiPage, type WikiExcerpt, type WikiSearchPage, normalizeWikiTitle, normalizeWikiQuery, namuSearchUrl, wikiSearchUrl, wikiUrl, wikiText, sectionUrl, SEARCH_PAGE_SIZE,
  controlId,wikiMove,withWikiRequest,loadWiki,loadWikiById,loadExcerpt,searchWiki } from './wikiReader.js';

const sessions=new WikiSessions();
const allowedMentions={parse:[] as never[],repliedUser:false};
const v2:MessageFlags.IsComponentsV2=MessageFlags.IsComponentsV2;
const ephemeral:MessageFlags.Ephemeral=MessageFlags.Ephemeral;
export const WIKI_ACTION = '동작';
export const WIKI_VIEW = 'view';
export const buildWikiCommand=()=>new SlashCommandBuilder()
  .setName(WIKI_COMMAND).setDescription('비공개 위키 검색 후보에서 문서를 선택 (위키백과 검색 전 확인)')
  .addStringOption(o=>o.setName(WIKI_ACTION).setDescription('보기 (기본)').setRequired(false).addChoices({name:'보기',value:WIKI_VIEW}))
  .addStringOption(o=>o.setName(WIKI_TITLE).setDescription('검색어 (개인정보 금지; 위키백과 선택 시 공개 API로 전송)').setRequired(false).setMaxLength(80))
  .addStringOption(o=>o.setName(WIKI_SOURCE).setDescription('한국어 위키백과 즉시 검색; 나무위키는 링크만; 비우면 확인').setRequired(false)
    .addChoices({name:'나무위키 (검색 링크만)',value:'namu'},{name:'한국어 위키백과 (검색어 전송)',value:'wikipedia'}))
  .toJSON();
export const wikiManifest=()=>({...buildWikiCommand(),integration_types:[0,1] as [0,1],contexts:[0,1,2] as [0,1,2]});
export const isWikiControl=(id:string)=>id.startsWith(WIKI_PREFIX);
const button=(label:string,id:string,disabled=false)=>new ButtonBuilder().setLabel(label).setCustomId(id)
  .setStyle(ButtonStyle.Secondary).setDisabled(disabled);
const link=(label:string,url:string)=>new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url);
const display=(content:string)=>new TextDisplayBuilder().setContent(content);
const row=(...buttons:ButtonBuilder[])=>new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
export function renderWiki(s:WikiSession,status?:string,collapsible=false){
  const files:AttachmentBuilder[]=[];
  const card=setContainerTone(new ContainerBuilder(),'muel');
  card.addTextDisplayComponents(display('## '+wikiText(s.page?.title??s.title,100)));
  if(s.page&&s.page.title!==s.title)card.addTextDisplayComponents(display('-# 요청 제목: '+wikiText(s.title,100)));
  if(status)card.addTextDisplayComponents(display(wikiText(status,300)));
  if(!s.page){
    const query=s.search?.query??s.title;
    if(s.search){
      const results=s.search.results;
      card.addTextDisplayComponents(display('### 한국어 위키백과 검색 결과 · 나무위키와 별개 출처'));
      card.addTextDisplayComponents(display('-# 검색어: '+wikiText(query,80)+' · 검색 API 보고 '+s.search.total+'건 · '+(Math.floor(s.search.offset/SEARCH_PAGE_SIZE)+1)+'페이지 (최대 6페이지)'));
      if(!results.length)card.addTextDisplayComponents(display('이 페이지에서 표시할 수 있는 문서를 찾지 못했습니다. 검색어를 바꾸거나 원문 검색을 여세요.'));
      for(const [i,entry] of results.entries()){
        card.addTextDisplayComponents(display('**'+(i+1)+'. '+wikiText(entry.title,100)+'**\n'+(entry.snippet?entry.snippet:'검색 발췌 없음')));
      }
      if(results.length)card.addActionRowComponents(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
        .setCustomId(controlId(s,'searchselect')).setPlaceholder('열어 볼 문서 선택').setMinValues(1).setMaxValues(1)
        .addOptions(results.map((entry,i)=>({label:wikiText(entry.title,95),value:String(i)})))));
      card.addActionRowComponents(row(button('이전 검색 결과',controlId(s,'searchprev'),s.search.offset===0),
        button('다음 검색 결과',controlId(s,'searchnext'),s.search.nextOffset===null)));
      card.addTextDisplayComponents(display('-# 검색 발췌: 한국어 위키백과 기여자, CC BY-SA 4.0. 검색 인덱스 발췌이며 상세 문서의 리비전과 다를 수 있습니다.'));
    }else if(s.searchMode==='consent'){
      card.addTextDisplayComponents(display('### 기본 검색 출처: 한국어 위키백과'));
      card.addTextDisplayComponents(display('검색어만 공개 위키백과 API로 보내 후보 목록을 찾습니다. 개인정보, 인증정보, 비밀을 입력하지 마세요.'));
      card.addActionRowComponents(row(button('후보 검색 (한국어 위키백과)',controlId(s,'fallback'))));
    }else if(s.searchMode==='wikipedia'){
      card.addTextDisplayComponents(display('한국어 위키백과 검색 결과를 불러오지 못했습니다. 다시 시도하거나 검색 원문을 열 수 있습니다.'));
      card.addActionRowComponents(row(button('한국어 위키백과 검색 재시도',controlId(s,'fallback'))));
    }else{
      card.addTextDisplayComponents(display('나무위키 검색 결과: 접근 및 재사용 조건·공개 API를 확인하지 못해 목록을 가져오지 않습니다. 검색 링크만 제공합니다 (동작 미검증).'));
      card.addActionRowComponents(row(button('한국어 위키백과 검색 (대체 출처)',controlId(s,'fallback'))));
      card.addTextDisplayComponents(display('-# 대체 검색을 선택하면 검색어만 한국어 위키백과 공개 API에 전송합니다.'));
    }
    card.addActionRowComponents(row(link('위키백과 검색 원문',wikiSearchUrl(query)),link('나무위키 검색 링크',namuSearchUrl(query)),link('CC BY-SA 4.0',LICENSE_URL)));
    card.addTextDisplayComponents(display('-# 검색 링크를 직접 열면 검색어가 해당 사이트에 전송됩니다. 개인정보·인증정보는 입력하지 마세요.'));
  }else{
    const page=s.page,section=page.sections[s.selected];
    card.addTextDisplayComponents(display('-# 한국어 위키백과 · 나무위키와 별개 출처 · 리비전 '+page.revision));
    addSeparator(card);
    card.addTextDisplayComponents(display('### '+section.label+'  ('+(s.selected+1)+'/'+page.sections.length+')'));
    const excerpt = s.excerpt?.available ? '**짧은 발췌 (생략됨)**\n'+s.excerpt.text : '본문 일부를 안전하게 표시할 수 없어 원문 링크로 안내합니다.';
    if (collapsible && s.excerpt?.available) {
      card.addCollapsibleComponents(new CollapsibleBuilder().addItems(new CollapsibleItemBuilder()
        .setLabel('짧은 발췌 펼치기').addTextDisplayComponents(display(excerpt))));
    } else card.addTextDisplayComponents(display(excerpt));
    if(s.excerpt?.table){
      const preview=s.excerpt.tablePreview;
      let png:Buffer|null=null;
      try{if(preview)png=renderWikiTable(preview,page.revision);}catch{/* text remains available */}
      if(preview){
        const alt=wikiTableAlt(preview);
        card.addTextDisplayComponents(display('### 표 일부 · '+preview.rows.length+' / '+preview.totalRows+'개 단순 행 (원문 전체 아님)'));
        if(png){
          const filename='wiki-table.png';
          files.push(new AttachmentBuilder(png,{name:filename,description:alt.slice(0,1024)}));
          card.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder()
            .setURL('attachment://'+filename).setDescription(alt.slice(0,1024))));
        }else card.addTextDisplayComponents(display('-# 표 이미지 생성 불가; 텍스트로 대신합니다.'));
        card.addTextDisplayComponents(display('-# PNG 글리프는 간략한 표시이며 라틴 문자는 대문자로 표현됩니다. 아래 텍스트가 정확한 기준입니다.'));
        card.addTextDisplayComponents(display('**표 텍스트**\n'+alt));
      }else card.addTextDisplayComponents(display('-# 표가 포함되어 있습니다. 안전한 단순 행을 추출하지 못해 원문 링크에서 안내합니다.'));
    }
    const footnote=page.sections.find(x=>x.label.replace(/^\d+(?:\.\d+)* /,'')==='각주');
    const links=[link('이 섹션 원문',sectionUrl(page,section)),link('CC BY-SA 4.0',LICENSE_URL)];
    if(footnote)links.push(link('각주 원문',sectionUrl(page,footnote)));
    card.addActionRowComponents(row(...links));
    const paths:ButtonBuilder[]=[];
    for(const [index,item] of (s.excerpt?.links??[]).slice(0,2).entries()) paths.push(button('문서: '+wikiText(item.title,55),controlId(s,index===0?'linka':'linkb')));
    if(footnote)paths.push(button('각주 섹션',controlId(s,'footnote')));
    if(s.history.length)paths.push(button('이전 문서',controlId(s,'back')));
    if(s.search)paths.push(button('검색 결과로',controlId(s,'searchback')));
    if(paths.length)card.addActionRowComponents(row(...paths));
    card.addTextDisplayComponents(display('-# 저자: 한국어 위키백과 기여자 (원문·편집 이력 참조). 발췌·생략 및 안전한 문자 표시로 변경됨. 동일조건변경허락 4.0.'));
    addSeparator(card);
    card.addActionRowComponents(row(button('이전 섹션',controlId(s,'prev'),s.selected===0),
      button('다음 섹션',controlId(s,'next'),s.selected===page.sections.length-1),
      button('이전 목차',controlId(s,'tocprev'),s.toc===0),
      button('다음 목차',controlId(s,'tocnext'),(s.toc+1)*PAGE_SIZE>=page.sections.length)));
    const start=s.toc*PAGE_SIZE;
    card.addTextDisplayComponents(display('-# 목차 '+(s.toc+1)+'/'+Math.ceil(page.sections.length/PAGE_SIZE)+(page.truncated?' · 앞부분만 표시':'')+' · 표/각주 전문은 원문에서 확인'));
    card.addActionRowComponents(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
      .setCustomId(controlId(s,'select')).setPlaceholder('읽을 섹션 선택').setMinValues(1).setMaxValues(1)
      .addOptions(page.sections.slice(start,start+PAGE_SIZE).map((x,i)=>({label:x.label,value:String(start+i),default:start+i===s.selected})))));
  }
  const size=measureLayout(card.toJSON());
  if(size.components>40||size.textCharacters>4000)throw new Error('wiki card too large');
  return {components:[card],flags:MessageFlags.IsComponentsV2 as MessageFlags.IsComponentsV2,allowedMentions,files,attachments:[]};
}
/** Every edit rechecks the actual guild/channel; no session flag can broaden scope. */
const editWiki = (interaction:ChatInputCommandInteraction|ButtonInteraction|StringSelectMenuInteraction,s:WikiSession,status?:string) =>
  deliverWikiLayout({
    mode: homeLayoutMode({guildId:interaction.guildId,channelId:interaction.channelId}),
    edit: payload=>interaction.editReply(payload),
    fixed: ()=>renderWiki(s,status),
    candidate: s.page&&s.excerpt?.available ? ()=>renderWiki(s,status,true) : undefined,
    observe: record=>console.info('[adaptive-layout] wiki edit',record),
  });

const errorReply=(content:string):InteractionReplyOptions=>({components:[display(content)],flags:[ephemeral,v2],allowedMentions});
const failV2=(content:string)=>({components:[display(content)],flags:v2,allowedMentions});
async function readFirst(title:string){
  return withWikiRequest(async()=>{
    const page=await loadWiki(title);
    let excerpt:WikiExcerpt|null=null;
    try{excerpt=await loadExcerpt(page,0);}catch{/* preserve useful source and TOC */}
    return {page,excerpt};
  });
}
async function readById(pageId:number){
  return withWikiRequest(async()=>{
    const page=await loadWikiById(pageId);
    let excerpt:WikiExcerpt|null=null;
    try{excerpt=await loadExcerpt(page,0);}catch{/* preserve source/TOC */}
    return {page,excerpt};
  });
}
type WikiDeps={
  sessions:WikiSessions;
  first:typeof readFirst;
  byId:typeof readById;
  search:(query:string,offset:number)=>Promise<WikiSearchPage>;
  section:(page:WikiPage,index:number)=>Promise<WikiExcerpt>;
};
const defaultDeps:WikiDeps={sessions,first:readFirst,byId:readById,search:(query,offset)=>withWikiRequest(()=>searchWiki(query,offset)),section:(page,index)=>withWikiRequest(()=>loadExcerpt(page,index))};
export async function handleWikiCommand(interaction:ChatInputCommandInteraction,deps=defaultDeps):Promise<void>{
  try{
    const action=interaction.options.getString(WIKI_ACTION);
    const rawTitle=interaction.options.getString(WIKI_TITLE);
    const source=interaction.options.getString(WIKI_SOURCE);
    const title=normalizeWikiQuery(rawTitle);
    if(action===null && rawTitle===null && source===null) {
      await interaction.reply({components:[display('## 위키 읽기\n/위키 동작:보기 문서:스텔라리스\n기본 한국어 위키백과 검색은 이 메시지에서 확인하면 검색어를 공개 API로 보내 비공개 후보를 표시합니다. 출처에서 한국어 위키백과를 직접 고르면 바로 검색합니다. 나무위키는 검색 링크만 제공합니다. 개인정보는 입력하지 마세요.')],flags:[ephemeral,v2],allowedMentions});return;
    }
    if((action!==null && action!==WIKI_VIEW) || (source!==null && source!=='namu' && source!=='wikipedia')) {
      await interaction.reply(errorReply('지원하지 않는 동작 또는 출처입니다. 동작:보기와 유효한 출처를 선택하세요.'));return;
    }
    if(!title) {
      await interaction.reply(errorReply(rawTitle===null ? '보기에는 문서 검색어가 필요합니다.' : '검색어가 유효하지 않습니다. URL·개인 식별정보·비밀번호나 인증키 없이 80자 이내의 공개 주제만 입력하세요.'));return;
    }
    await interaction.deferReply({flags:ephemeral});
    const s=deps.sessions.create(interaction.user.id,title,null,null);
    if(source==='wikipedia'){
      s.searchMode='wikipedia';
      try{s.search=await deps.search(title,0);}catch{/* render honest unavailable and retry */}
    }else if(source!=='namu') s.searchMode='consent';
    const message=await editWiki(interaction,s);
    s.message=message.id;
  }catch{
    // No search text, URLs, interaction payload or error details persisted/logged.
    try{
      if(interaction.deferred||interaction.replied)await interaction.editReply(failV2('위키 조회를 완료하지 못했습니다. 다시 시도하세요.'));
      else await interaction.reply(errorReply('위키 조회를 완료하지 못했습니다.'));
    }catch{/* Never fall back to a public response */}
  }
}
export async function handleWikiControl(interaction:ButtonInteraction|StringSelectMenuInteraction,deps=defaultDeps):Promise<void>{
  const fail=async(message:string)=>{try{await interaction.reply(errorReply(message));}catch{/* no public fallback */}};
  if(!interaction.message.flags.has(ephemeral)){await fail('이 컨트롤은 비공개 위키에서만 사용할 수 있습니다.');return;}
  const claim=deps.sessions.claim(interaction.customId,interaction.user.id,interaction.message.id);
  if(!claim){await fail('만료되었거나 이미 변경된 위키 컨트롤입니다. /위키를 다시 실행하세요.');return;}
  const {s,action}=claim;
  try{
    if(!s.page&&interaction.isButton()&&(action==='fallback'||action==='searchnext'||action==='searchprev')){
      const prior=s.search;
      const offset=action==='fallback'?0:action==='searchnext'?prior?.nextOffset:
        prior&&prior.offset>0?prior.offset-SEARCH_PAGE_SIZE:null;
      if(offset===null||offset===undefined){await fail('검색 범위를 벗어났습니다.');return;}
      await interaction.deferUpdate();
      let search:WikiSearchPage;
      try{search=await deps.search(prior?.query??s.title,offset);}
      catch{await editWiki(interaction,s,'한국어 위키백과 검색을 완료하지 못했습니다. 잠시 뒤 다시 시도하세요.');return;}
      const next={...s,search,searchMode:'wikipedia' as const,revision:s.revision+1};
      await editWiki(interaction,next);Object.assign(s,next);
      return;
    }
    if(!s.page&&s.search&&action==='searchselect'&&interaction.isStringSelectMenu()){
      const value=interaction.values.length===1?interaction.values[0]:undefined;
      const result=typeof value==='string'&&/^[0-4]$/.test(value)?s.search.results[Number(value)]:undefined;
      if(!result){await fail('유효한 검색 결과를 선택하세요.');return;}
      await interaction.deferUpdate();
      let selected:Awaited<ReturnType<typeof readById>>;
      try{
        selected=await deps.byId(result.pageId);
        if(selected.page.pageId!==result.pageId)throw new Error('wiki page mismatch');
      }catch{await editWiki(interaction,s,'선택 문서 조회를 완료하지 못했습니다. 같은 결과를 다시 선택할 수 있습니다.');return;}
      const next={...s,title:result.title,...selected,selected:0,toc:0,history:[],revision:s.revision+1};
      await editWiki(interaction,next);Object.assign(s,next);
      return;
    }
    if(s.page&&s.search&&action==='searchback'&&interaction.isButton()){
      await interaction.deferUpdate();
      const next={...s,title:s.search.query,page:null,excerpt:null,selected:0,toc:0,history:[],revision:s.revision+1};
      await editWiki(interaction,next);Object.assign(s,next);return;
    }
    if (interaction.isButton() && s.page && (action==='linka'||action==='linkb'||action==='back')) {
      await interaction.deferUpdate();
      if(action==='back'){
        const old=s.history.at(-1);
        if(!old){await editWiki(interaction,s,'이전 문서가 없습니다.');return;}
        const next={...s,...old,history:s.history.slice(0,-1),revision:s.revision+1};
        await editWiki(interaction,next);Object.assign(s,next);return;
      }
      const item=s.excerpt?.links[action==='linka'?0:1];
      const title=normalizeWikiTitle(item?.title);
      if(!title||item?.url!==wikiUrl(title)||s.history.length>=3){
        await editWiki(interaction,s,'문서 이동 한도 또는 링크 검증 실패. 이전 문서로 돌아가거나 원문을 여세요.');return;
      }
      let linked:Awaited<ReturnType<typeof readFirst>>;
      try{linked=await deps.first(title);}
      catch{await editWiki(interaction,s,'연결 문서 조회 실패. 원문을 열거나 다시 시도하세요.');return;}
      const previous={title:s.title,page:s.page,selected:s.selected,toc:s.toc,excerpt:s.excerpt};
      const next={...s,title,...linked,selected:0,toc:0,history:[...s.history,previous],revision:s.revision+1};
      await editWiki(interaction,next);Object.assign(s,next);
      return;
    }
    if((action==='select')!==interaction.isStringSelectMenu()){await fail('잘못된 위키 컨트롤입니다.');return;}
    const move=wikiMove(s,action,interaction.isStringSelectMenu()&&interaction.values.length===1?interaction.values[0]:undefined);
    if(!move){await fail('목차 범위를 벗어났습니다.');return;}
    await interaction.deferUpdate();
    let excerpt=s.excerpt;
    if(move.selected!==s.selected || (action==='select'&&!s.excerpt)){
      try{excerpt=await deps.section(s.page!,move.selected);}
      catch{excerpt=null;}
    }
    const next={...s,...move,excerpt,revision:s.revision+1};
    await editWiki(interaction,next);
    Object.assign(s,next);
  }catch{
    try{if(interaction.deferred||interaction.replied)await interaction.followUp(errorReply('위키 페이지 변경을 완료하지 못했습니다. /위키를 다시 실행하세요.'));
      else await fail('위키 페이지 변경을 완료하지 못했습니다.');}catch{/* no public fallback */}
  }finally{deps.sessions.release(s);}
}
