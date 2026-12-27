import { runSyntheticSocialEval } from '../src/socialEvalSynthetic.js';
// Standalone offline fixture checks. No provider adapter or external inputs.
const reference = runSyntheticSocialEval('synthetic-reference-mock');
const candidate = runSyntheticSocialEval('gemini-candidate-mock');
const negative = runSyntheticSocialEval('gemini-candidate-mock', 'negative');
console.log(JSON.stringify({ reference, candidate, negativeControl: negative }, null, 2));
if (reference.passed !== reference.total || candidate.passed !== candidate.total || negative.passed !== 0) process.exitCode = 1;
