// Voice for screens: the exact names of CONTRACTS §5, from src/voice (agent D).
// Screens import voice only from here, so tests can mock one module.
// §12: the server calls (status, speech, talk) send the account's bearer token (ui/api.ts).
export { canRecord, startRecording } from '../voice/record';
export { play, speakText, stopAudio } from '../voice/speak';
export { getStatus, scoreSpeech, transcribe, talk, testAnthropicKey, testSpeechKey } from './api';
export { checkTones } from '../voice/tones';
