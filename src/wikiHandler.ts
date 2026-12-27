import { renderWikiTable, wikiTableAlt } from './wikiTable.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags,
  SlashCommandBuilder, StringSelectMenuBuilder, TextDisplayBuilder, AttachmentBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder,
  type ButtonInteraction, type ChatInputCommandInteraction, type StringSelectMenuInteraction, type InteractionReplyOptions,
} from 'discord.js';
import { addSeparator, setContainerTone, countComponents } from './rendering/discordComponentsV2.js';
import { WIKI_COMMAND,WIKI_SOURCE,WIKI_TITLE,WIKI_PREFIX, PAGE_SIZE, LICENSE_URL,
  WikiSessions, type WikiSession, type WikiPage, type WikiExcerpt, normalizeWikiTitle, namuUrl, wikiUrl, wikiText, sectionUrl,
  controlId,wikiMove,withWikiRequest,loadWiki,loadExcerpt } from './wikiReader.js';

const sessions=new WikiSessions();
const allowedMentions={parse:[] as never[],repliedUser:false};
const v2:MessageFlags.IsComponentsV2=MessageFlags.IsComponentsV2;
const ephemeral:MessageFlags.Ephemeral=MessageFlags.Ephemeral;
export const buildWikiCommand=()=>new SlashCommandBuilder()
  .setName(WIKI_COMMAND).setDescription('위키 문서의 목차와 일부 내용을 비공개로 읽기')
  .addStringOption(o=>o.setName(WIKI_TITLE).setDescription('주소가 아닌 문서 제목').setRequired(false).setMaxLength(80))
  .addStringOption(o=>o.setName(WIKI_SOURCE).setDescription('기본 나무위키 링크; 위키백과는 별도 공개 API 조회').setRequired(false)
    .addChoices({name:'나무위키 (원문 링크만)',value:'namu'},{name:'한국어 위키백과 (문서 제목 전송)',value:'wikipedia'}))
  .toJSON();
export const wikiManifest=()=>({...buildWikiCommand(),integration_types:[0,1] as [0,1],contexts:[0,1,2] as [0,1,2]});
export const isWikiControl=(id:string)=>id.startsWith(WIKI_PREFIX);
const button=(label:string,id:string,disabled=false)=>new ButtonBuilder().setLabel(label).setCustomId(id)
  .setStyle(ButtonStyle.Secondary).setDisabled(disabled);
const link=(label:string,url:string)=>new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link).setURL(url);
const display=(content:string)=>new TextDisplayBuilder().setContent(content);
const row=(...buttons:ButtonBuilder[])=>new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
export function renderWiki(s:WikiSession,status?:string){
  const files:AttachmentBuilder[]=[];
  const card=setContainerTone(new ContainerBuilder(),'muel');
  card.addTextDisplayComponents(display('## '+wikiText(s.page?.title??s.title,100)));
  if(s.page&&s.page.title!==s.title)card.addTextDisplayComponents(display('-# 요청 제목: '+wikiText(s.title,100)));
  if(status)card.addTextDisplayComponents(display(wikiText(status,300)));
  if(!s.page){
    card.addTextDisplayComponents(display('나무위키 본문: 접근 및 재사용 조건을 확인하지 못해 이곳에서 불러오지 않습니다. 원문 열기만 가능합니다.'));
    card.addActionRowComponents(row(link('나무위키 원문 열기',namuUrl(s.title)),
      button('한국어 위키백과 조회',controlId(s,'fallback'))));
    card.addTextDisplayComponents(display('-# 대체 조회를 선택하면 문서 제목만 한국어 위키백과 공개 API에 전송합니다.'));
  }else{
    const page=s.page,section=page.sections[s.selected];
    card.addTextDisplayComponents(display('-# 한국어 위키백과 · 나무위키와 별개 출처 · 리비전 '+page.revision));
    addSeparator(card);
    card.addTextDisplayComponents(display('### '+section.label+'  ('+(s.selected+1)+'/'+page.sections.length+')'));
    card.addTextDisplayComponents(display(s.excerpt?.available?'**짧은 발췌 (생략됨)**\n'+s.excerpt.text:'본문 일부를 안전하게 표시할 수 없어 원문 링크로 안내합니다.'));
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
  if(countComponents(card.toJSON())>40)throw new Error('wiki card too large');
  return {components:[card],flags:MessageFlags.IsComponentsV2 as MessageFlags.IsComponentsV2,allowedMentions,files,attachments:[]};
}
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
type WikiDeps={
  sessions:WikiSessions;
  first:typeof readFirst;
  section:(page:WikiPage,index:number)=>Promise<WikiExcerpt>;
};
const defaultDeps:WikiDeps={sessions,first:readFirst,section:(page,index)=>withWikiRequest(()=>loadExcerpt(page,index))};
export async function handleWikiCommand(interaction:ChatInputCommandInteraction,deps=defaultDeps):Promise<void>{
  try{
    const rawTitle=interaction.options.getString(WIKI_TITLE);
    const title=normalizeWikiTitle(rawTitle);
    if(!title){await interaction.reply({components:[display(rawTitle ? 'URL 대신 80자 이내의 일반 문서 제목을 입력하세요.' : '## 위키 읽기\n/위키 문서:스텔라리스\n나무위키는 원문 링크만 제공합니다. 출처를 한국어 위키백과로 선택하면 제목을 공개 API에 보내고 비공개로 목차·일부 본문을 표시합니다.')], flags:[ephemeral,v2],allowedMentions});return;}
    await interaction.deferReply({flags:ephemeral});
    let page:WikiPage|null=null,excerpt:WikiExcerpt|null=null;
    if(interaction.options.getString(WIKI_SOURCE)==='wikipedia'){
      try{({page,excerpt}=await deps.first(title));}catch{
        await interaction.editReply({components:[display('한국어 위키백과 조회 제한 또는 문서 없음. 잠시 뒤 다시 시도하세요.'),row(link('위키백과 원문',wikiUrl(title)))],flags:v2,allowedMentions});
        return;
      }
    }
    const s=deps.sessions.create(interaction.user.id,title,page,excerpt);
    const message=await interaction.editReply(renderWiki(s));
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
    if(action==='fallback'&&interaction.isButton()&&!s.page){
      await interaction.deferUpdate();
      try{
        const {page,excerpt}=await deps.first(s.title);
        const next={...s,page,excerpt,selected:0,toc:0,revision:s.revision+1};
        await interaction.editReply(renderWiki(next));
        Object.assign(s,next);
      }catch{await interaction.editReply(renderWiki(s,'한국어 위키백과 조회를 완료하지 못했습니다. 원문을 열거나 다시 시도하세요.'));}
      return;
    }
    if (interaction.isButton() && s.page && (action==='linka'||action==='linkb'||action==='back')) {
      await interaction.deferUpdate();
      if(action==='back'){
        const old=s.history.at(-1);
        if(!old){await interaction.editReply(renderWiki(s,'이전 문서가 없습니다.'));return;}
        const next={...s,...old,history:s.history.slice(0,-1),revision:s.revision+1};
        await interaction.editReply(renderWiki(next));Object.assign(s,next);return;
      }
      const item=s.excerpt?.links[action==='linka'?0:1];
      const title=normalizeWikiTitle(item?.title);
      if(!title||item?.url!==wikiUrl(title)||s.history.length>=3){
        await interaction.editReply(renderWiki(s,'문서 이동 한도 또는 링크 검증 실패. 이전 문서로 돌아가거나 원문을 여세요.'));return;
      }
      try{
        const {page,excerpt}=await deps.first(title);
        const previous={title:s.title,page:s.page,selected:s.selected,toc:s.toc,excerpt:s.excerpt};
        const next={...s,title,page,excerpt,selected:0,toc:0,history:[...s.history,previous],revision:s.revision+1};
        await interaction.editReply(renderWiki(next));Object.assign(s,next);
      }catch{await interaction.editReply(renderWiki(s,'연결 문서 조회 실패. 원문을 열거나 다시 시도하세요.'));}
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
    await interaction.editReply(renderWiki(next));
    Object.assign(s,next);
  }catch{
    try{if(interaction.deferred||interaction.replied)await interaction.followUp(errorReply('위키 페이지 변경을 완료하지 못했습니다. /위키를 다시 실행하세요.'));
      else await fail('위키 페이지 변경을 완료하지 못했습니다.');}catch{/* no public fallback */}
  }finally{deps.sessions.release(s);}
}
