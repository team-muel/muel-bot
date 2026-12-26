import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  CollapsibleBuilder,
  CollapsibleItemBuilder,
  ContainerBuilder,
  MessageFlags,
  type MessageCreateOptions,
} from 'discord.js';
import type { LayoutBlock, LayoutPlan } from './adaptiveLayout.js';
import {
  addImageGallery,
  addSeparator,
  addText,
  buttonStyle,
  countComponents,
  heading,
  metadataDisplay,
  setContainerTone,
  textDisplay,
  V2_TOTAL_COMPONENT_LIMIT,
} from './discordComponentsV2.js';
import { DISCORD_LIMITS, DISCORD_SAFE } from './discordLimits.js';
import { formatPublishedAtForFooter } from './discordRenderer.js';

/** Discord allows 4,000 characters over all text in one message. */
export const V2_MESSAGE_TEXT_LIMIT = 4_000;

/** A block's text, or a throw when showing it would drop part of it. */
const wholeText = (what: string, value: string, max?: number): ReturnType<typeof textDisplay> => {
  const text = textDisplay(value, max);
  if (value.trim() && text?.data.content !== value.trim()) throw new Error(`${what} would be cut`);
  return text;
};

const addBlock = (container: ContainerBuilder, block: LayoutBlock, plan: LayoutPlan): void => {
  switch (block.kind) {
    case 'heading': {
      const [source, author, publishedAt] = block.meta;
      addText(container, heading(block.title));
      addText(container, metadataDisplay([source, author, formatPublishedAtForFooter(publishedAt)]));
      return;
    }
    case 'schedule':
      addText(container, wholeText('Adaptive schedule', block.lines.join('\n')));
      return;
    case 'body': {
      // Formatting can expand a preview after the initial body split (e.g.
      // every hashtag line gets a prefix). Never count a truncated plan as
      // usable or lose its source text in adaptive mode.
      const text = wholeText('Adaptive body', block.text, DISCORD_SAFE.communityBodyNoImage);
      addSeparator(container);
      addText(container, text);
      return;
    }
    case 'highlights':
      addText(container, wholeText('Adaptive highlights', `### 주요 내용\n${block.items.map((item) => `- ${item}`).join('\n')}`, V2_MESSAGE_TEXT_LIMIT));
      return;
    case 'images':
      if (block.lead) {
        addImageGallery(container, block.urls.slice(0, 1), plan.imageDescription);
        addImageGallery(container, block.urls.slice(1), plan.imageDescription);
      } else {
        addImageGallery(container, block.urls, plan.imageDescription);
      }
      return;
    case 'collapsed': {
      const text = textDisplay(block.text, V2_MESSAGE_TEXT_LIMIT);
      if (!text || text.data.content !== block.text.trim()) throw new Error('Collapsed text would be cut');
      container.addCollapsibleComponents(new CollapsibleBuilder().addItems(
        new CollapsibleItemBuilder().setLabel(block.label).addTextDisplayComponents(text),
      ));
      return;
    }
    case 'actions': {
      const row = new ActionRowBuilder<ButtonBuilder>();
      for (const link of block.links) {
        if (!/^https?:\/\//i.test(link.url) || link.url.length > DISCORD_LIMITS.url) continue;
        row.addComponents(new ButtonBuilder()
          .setLabel(link.label.slice(0, DISCORD_LIMITS.buttonLabel))
          .setStyle(ButtonStyle.Link)
          .setURL(link.url));
      }
      for (const action of block.buttons.slice(0, DISCORD_LIMITS.buttonsPerRow - row.components.length)) {
        const button = new ButtonBuilder()
          .setLabel(action.label.slice(0, DISCORD_LIMITS.buttonLabel))
          .setStyle(buttonStyle(action.style))
          .setCustomId(action.customId.slice(0, DISCORD_LIMITS.customId));
        if (action.emoji) button.setEmoji(action.emoji);
        row.addComponents(button);
      }
      if (row.components.length > 0) container.addActionRowComponents(row);
    }
  }
};

const textLength = (value: unknown): number => {
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + textLength(item), 0);
  if (!value || typeof value !== 'object') return 0;
  const record = value as Record<string, unknown>;
  return (typeof record.content === 'string' ? record.content.length : 0)
    + textLength(record.components) + textLength(record.items);
};

const componentCount = (value: unknown): number => {
  if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + componentCount(item), 0);
  if (!value || typeof value !== 'object') return 0;
  const { items, components, ...self } = value as Record<string, unknown>;
  // Collapsible items hold components but are not components themselves.
  return countComponents(self) + componentCount(components)
    + (Array.isArray(items) ? items.reduce<number>((sum, item) => sum + componentCount((item as { components?: unknown }).components), 0) : 0);
};

/** Throws when the plan does not fit Discord's limits; nothing is sent here. */
export const renderLayoutPlan = (plan: LayoutPlan): MessageCreateOptions => {
  const container = setContainerTone(new ContainerBuilder(), plan.tone);
  for (const block of plan.blocks) addBlock(container, block, plan);

  const serialized = container.toJSON();
  const total = componentCount(serialized);
  if (total > V2_TOTAL_COMPONENT_LIMIT) throw new Error(`Adaptive layout uses ${total} components`);
  const text = textLength(serialized);
  if (text > V2_MESSAGE_TEXT_LIMIT) throw new Error(`Adaptive layout uses ${text} text characters`);

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [], repliedUser: false },
  };
};
