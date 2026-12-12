import { config } from './config.js';

// Research jobs legitimately wait on AI-Q for up to aiqPollTimeoutMs; every
// other job type is short-lived and gets the generic ceiling.
const RESEARCH_JOB_MARGIN_MS = 5 * 60_000;

export const getJobDeadlineMs = (type: string): number => {
  if (type === 'research_user_dm' || type === 'research_user_dm_poll') {
    return Math.max(config.jobTimeoutMs, config.aiqPollTimeoutMs + RESEARCH_JOB_MARGIN_MS);
  }
  return config.jobTimeoutMs;
};
