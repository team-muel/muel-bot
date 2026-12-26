import { commandCard, type CommandCardPayload } from './commandReply.js';
import { privacyNotice } from './privacyHold.js';

/** The command form of the privacy notice. The first line is the heading. */
export const privacyCard = (ownedArchive: boolean): CommandCardPayload => {
  const [title, ...body] = privacyNotice(ownedArchive).split('\n');
  return commandCard(title!, body.join('\n\n'));
};
