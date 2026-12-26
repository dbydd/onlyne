// Same CLI and state as a terminal launch. The host keeps stdin open for the life of its VM.
// On a host crash or in-place upgrade there may be no unload hook to send SIGTERM.
import '../../packages/mcp-server/src/main.ts';

process.stdin.once('end', () => process.emit('SIGTERM', 'SIGTERM'));
process.stdin.resume();
