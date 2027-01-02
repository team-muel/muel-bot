# Local mercenary dialogue (MUE-53)

Home observed one generic reply during an exchange. The legacy day quota required AI message count < human count, so no autonomous openings; the loop processed one eligible actor and the >3 AI restriction disabled model speech. The separate Edge MindLogic provider has no verified live credentials or operation. This patch does not restore it or introduce a provider. Existing non-dialogue action behavior is unchanged.

Lobby host may set boolean aiDialogue; missing defaults to enabled, invalid persisted values fail closed. OFF suppresses day and defense speech, not votes or night actions. Day speech uses a bounded public-town context of at most 32 recent messages for topic classification, never repeats user text or names and never sends it outside. Stable rotating speaker order; one per living AI per phase, 4s opening and inter-message pace, cap 11; multiplayer also caps to two opening turns plus human messages. Actual timestamps/deadline and lease are enforced in a phase-locked service-role RPC. Marker and phase-tagged message commit together; retries cannot duplicate the marker. Failed defense speech does not stop the verdict ballot. Not a semantic model or proof of natural-language reasoning.

Rollout order: apply additive migration, then deploy match-settings and match-ai-act, then Tree toggle. Old settings remain valid. Do not expose RPC to client. Live Home user test and real provider evaluation remain separate. No live model calls in tests.

Host setting changes merge atomically with concurrent pace/neutral settings writes, preserving unrelated keys. The settings RPC also writes its public event in the same transaction; the Tree switch uses the authoritative boolean in the endpoint response until a fresh match snapshot arrives.
