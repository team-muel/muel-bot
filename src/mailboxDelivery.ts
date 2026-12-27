/** The two external claim labels are presentation, never authenticated identity. */
export type MailboxDeliverySender = 'muel' | 'chatgpt' | 'irene';
export const mailboxConnectionSender = (kind: string): Exclude<MailboxDeliverySender, 'muel'> | null =>
  kind === 'private_delivery_chatgpt' ? 'chatgpt' : kind === 'private_delivery_irene' ? 'irene' : null;

export const mailboxConnectionPart = (sender: MailboxDeliverySender) => {
  const label = sender === 'muel' ? 'MUEL' : sender === 'chatgpt' ? 'CHATGPT' : sender === 'irene' ? 'IRENE' : null;
  if (!label) throw new Error('unsupported private delivery sender');
  const external = sender !== 'muel';
  return {
    type: 'info-card' as const, tone: 'muel' as const,
    title: 'Muel · 개인 채널 연결 확인',
    body: [
      `*${label} / PRIVATE DELIVERY*`,
      external
        ? `이 메시지는 ${sender === 'chatgpt' ? 'ChatGPT' : 'Irene'}에서 Muel을 통해 전달한 것으로 등록된 테스트입니다. 앞으로 요청하신 보고서와 산출물을 이 DM으로 전달할 수 있습니다.`
        : '개인 편지함을 켰어. 앞으로 요청한 보고서와 산출물은 기존 개인 DM 전달 경로에서 받을 수 있어. 끄려면 `/편지함 끄기:true`를 입력해 줘.',
    ].join('\n\n'),
    fields: [
      { name: '전송 경로', value: 'Agents → Muel → Discord DM' },
      { name: '수신 범위', value: '등록된 운영자 한 명에게만 전달' },
    ],
    footer: external ? '발신자 표기: 생산자 선언 (개별 에이전트 신원 미검증)' : 'Muel 로컬 연결 확인 · 외부 에이전트 전송 시험 아님',
  };
};
