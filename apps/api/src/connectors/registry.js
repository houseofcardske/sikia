import { mailConnector } from './types';
// Placeholder connectors. Replace each with the real provider integration.
function stub(channel) {
    return {
        channel,
        async send() {
            throw new Error(`${channel} connector not configured yet`);
        },
        async healthCheck() {
            return {
                state: "AMBER",
                reason: "Not configured yet",
                checkedAt: new Date().toISOString(),
            };
        },
    };
}
export const connectors = [
    stub("VOICE"),
    stub("WHATSAPP"),
    stub("MESSENGER"),
    stub("INSTAGRAM"),
    mailConnector,
    stub("SMS"),
];
