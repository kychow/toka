import { startMockLlm } from './index.ts';

const port = Number(process.env.PORT ?? 9000);
const { url } = await startMockLlm({ port });
console.log(`mock-llm listening on ${url}`);
