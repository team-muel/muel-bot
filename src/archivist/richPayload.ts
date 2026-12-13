import type { Message } from 'discord.js';

const collectComponentText = (value: unknown, out: string[] = []): string[] => {
  if (Array.isArray(value)) {
    for (const item of value) collectComponentText(item, out);
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  const record = value as Record<string, unknown>;
  for (const key of ['content', 'title', 'description', 'label', 'name']) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) out.push(candidate.trim());
  }
  for (const key of ['components', 'accessory', 'items', 'fields']) {
    if (key in record) collectComponentText(record[key], out);
  }
  return out;
};

const componentJson = (component: unknown): Record<string, unknown> => {
  if (component && typeof component === 'object' && 'toJSON' in component
      && typeof (component as { toJSON?: unknown }).toJSON === 'function') {
    return ((component as { toJSON: () => unknown }).toJSON() ?? {}) as Record<string, unknown>;
  }
  return (component ?? {}) as Record<string, unknown>;
};

function serializeEmbed(messageId: string, embedIndex: number, embed: Message<true>['embeds'][number]) {
  const raw = embed.toJSON();
  return {
    message_id: messageId,
    embed_index: embedIndex,
    embed_type: raw.type ?? null,
    title: raw.title ?? null,
    description: raw.description ?? null,
    url: raw.url ?? null,
    color: raw.color ?? null,
    embed_timestamp: raw.timestamp ?? null,
    author: raw.author ?? null,
    footer: raw.footer ?? null,
    fields: raw.fields ?? [],
    image: raw.image ?? null,
    thumbnail: raw.thumbnail ?? null,
    video: raw.video ?? null,
    provider: raw.provider ?? null,
    raw,
    updated_at: new Date().toISOString(),
  };
}

function serializeComponent(messageId: string, componentIndex: number, component: unknown) {
  const raw = componentJson(component);
  const projected = [...new Set(collectComponentText(raw))].join('\n').trim();
  return {
    message_id: messageId,
    component_index: componentIndex,
    component_type: Number(raw.type ?? -1),
    text_projection: projected || null,
    raw,
    updated_at: new Date().toISOString(),
  };
}

function projectRichText(message: Message<true>): string {
  const parts: string[] = [];
  if (message.content?.trim()) parts.push(message.content.trim());
  for (const embed of message.embeds) {
    const raw = embed.toJSON();
    if (raw.title?.trim()) parts.push(raw.title.trim());
    if (raw.description?.trim()) parts.push(raw.description.trim());
    for (const field of raw.fields ?? []) {
      if (field.name?.trim()) parts.push(field.name.trim());
      if (field.value?.trim()) parts.push(field.value.trim());
    }
    if (raw.footer?.text?.trim()) parts.push(raw.footer.text.trim());
    if (raw.author?.name?.trim()) parts.push(raw.author.name.trim());
  }
  for (const component of message.components as readonly unknown[]) {
    parts.push(...collectComponentText(componentJson(component)));
  }
  return [...new Set(parts.map((part) => part.trim()).filter(Boolean))].join('\n').trim();
}

export const richPayload = (message: Message<true>) => ({
  message_id: message.id,
  edited_at: message.editedAt?.toISOString() ?? null,
  rendered_text: projectRichText(message),
  embeds: message.embeds.map((embed, index) => serializeEmbed(message.id, index, embed)),
  components: message.components.map((component, index) => serializeComponent(message.id, index, component)),
});
