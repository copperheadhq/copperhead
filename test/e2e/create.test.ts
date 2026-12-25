import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execa } from 'execa';
import { createServer, Server } from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

let mockServer: Server;
let mockPort = 0;
let currentRunDir = '';

beforeAll(async () => {
  mockServer = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk.toString(); });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      const messages = parsed.messages || [];
      const systemStr = JSON.stringify(messages);
      
      const assistantMessages = messages.filter((m: any) => m.role === 'assistant');
      const toolCallsMade = assistantMessages.flatMap((m: any) => m.tool_calls || []).map((tc: any) => tc.function.name);
      const hasCalled = (name: string) => toolCallsMade.includes(name);

      const toolMessages = messages.filter((m: any) => m.role === 'tool');
      const lastToolMsg = toolMessages[toolMessages.length - 1];
      const lastContent = lastToolMsg ? (typeof lastToolMsg.content === 'string' ? lastToolMsg.content : JSON.stringify(lastToolMsg.content)) : '';

      const respond = (tools: any[]) => {
        const toolCalls = tools.map((t, i) => ({
          id: 'call_' + Date.now() + '_' + i,
          type: 'function',
          function: { name: t.name, arguments: JSON.stringify(t.args) }
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          created: Date.now(),
          model: 'mock',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Step', tool_calls: toolCalls }, finish_reason: 'tool_calls' }]
        }));
      };

      const propose = { name: 'propose_change', args: { id: 'c' + Date.now(), why: 't', what_changes: 't', tasks: 't' } };
      const validate = { name: 'validate_change', args: {} };
      const finish = (summary: string) => ({ name: 'finish', args: { outcome: 'done', summary } });

      const getWriteOrEdit = (relPath: string, content: string) => {
          const p = path.join(currentRunDir, relPath);
          fs.mkdirSync(path.dirname(p), { recursive: true });
          if (fs.existsSync(p)) {
              const oldStr = fs.readFileSync(p, 'utf8');
              if (oldStr.includes(content.trim())) return null;
              return { name: 'edit_file', args: { path: relPath, old_string: oldStr, new_string: oldStr + '\n' + content, replace_all: true } };
          } else {
              return { name: 'write_file', args: { path: relPath, content } };
          }
      };

      try {
        if (lastContent.includes('cannot finish yet')) {
            let recoveryCalls = [];
            if (lastContent.includes('draft_bom')) recoveryCalls.push({ name: 'draft_bom', args: {} });
            if (lastContent.includes('check_drift')) recoveryCalls.push({ name: 'check_drift', args: {} });
            if (lastContent.includes('run_erc')) recoveryCalls.push({ name: 'run_erc', args: {} });
            if (lastContent.includes('run_drc')) recoveryCalls.push({ name: 'run_drc', args: {} });
            if (recoveryCalls.length > 0) return respond(recoveryCalls);
        }

        const hasProposed = hasCalled('propose_change');
        const hasEdited = hasCalled('write_file') || hasCalled('edit_file') || hasCalled('draft_schematic');

        if (systemStr.includes('Stage 1 of the create pipeline')) {
          if (!hasProposed) return respond([propose, validate]);
          const act = getWriteOrEdit('docs/SPEC.md', '## Budgets\n1. 5V\nPower: 1W\n');
          if (act) return respond([act]);
          if (!hasCalled('check_drift')) return respond([{ name: 'check_drift', args: {} }]);
          return respond([finish('s1')]);
        }
        
        if (systemStr.includes('Stage 2: architecture')) {
          if (!hasProposed) return respond([propose, validate]);
          const act = getWriteOrEdit('docs/SUBSYSTEMS.md', '## Power\nPower subsystem provides 5V.\n');
          if (act) return respond([act]);
          if (!hasCalled('check_drift')) return respond([{ name: 'check_drift', args: {} }]);
          return respond([finish('s2')]);
        }

        if (systemStr.includes('Stage 3: part selection')) {
          if (!hasProposed) return respond([propose, validate]);
          const intent = JSON.stringify({ version: 1, parts: [{ ref: "R1", libId: "Device:R", value: "10k", footprint: "Resistor_SMD:R_0603_1608Metric", group: "Power", rationale: "Pull-up", mpn: "RC0603JR-0710KL" }] });
          const act = getWriteOrEdit('docs/parts.intent.json', intent);
          if (act) return respond([act]);
          if (!hasCalled('draft_bom')) return respond([{ name: 'draft_bom', args: {} }]);
          if (!hasCalled('check_drift')) return respond([{ name: 'check_drift', args: {} }]);
          return respond([finish('s3')]);
        }

        if (systemStr.includes('Stage 4: schematic')) {
          if (!hasProposed) return respond([propose, validate]);
          if (!hasEdited) {
              const intent = JSON.stringify({ version: 1, parts: [{ ref: "R1", libId: "Device:R", value: "10k", footprint: "Resistor_SMD:R_0603_1608Metric", group: "Power" }], nets: [], noConnect: ["R1.1", "R1.2"] });
              return respond([{ name: 'draft_schematic', args: { intent_json: intent } }]);
          }
          if (!hasCalled('run_erc')) return respond([{ name: 'run_erc', args: {} }]);
          if (!hasCalled('check_drift')) return respond([{ name: 'check_drift', args: {} }]);
          return respond([finish('s4')]);
        }

        if (systemStr.includes('Stage 5: first-draft layout')) {
          if (!hasProposed) return respond([propose, validate]);
          const act = getWriteOrEdit('docs/LAYOUT.md', '## Draft quality\nAll good.\n');
          if (act) return respond([act]);
          if (!hasCalled('run_drc')) return respond([{ name: 'run_drc', args: {} }]);
          if (!hasCalled('check_drift')) return respond([{ name: 'check_drift', args: {} }]);
          return respond([finish('s5')]);
        }

        if (systemStr.includes('Stage 6: outputs package')) {
          if (!hasProposed) return respond([propose, validate]);
          fs.mkdirSync(path.join(currentRunDir, 'outputs'), { recursive: true });
          const act = getWriteOrEdit('outputs/board.gbr', 'G04 Gerber*');
          if (act) return respond([act]);
          if (!hasCalled('check_drift')) return respond([{ name: 'check_drift', args: {} }]);
          return respond([finish('s6')]);
        }

        if (systemStr.includes('Stage 7: firmware scaffold')) {
          if (!hasProposed) return respond([propose, validate]);
          fs.mkdirSync(path.join(currentRunDir, 'firmware'), { recursive: true });
          const act = getWriteOrEdit('firmware/README.md', '# No firmware\nNothing to program.\n');
          if (act) return respond([act]);
          if (!hasCalled('check_drift')) return respond([{ name: 'check_drift', args: {} }]);
          return respond([finish('s7')]);
        }

        if (systemStr.includes('Stage 8: DEVPLAN.md')) {
          if (!hasProposed) return respond([propose, validate]);
          const act = getWriteOrEdit('docs/DEVPLAN.md', '## Plan\nGood plan.\n');
          if (act) return respond([act]);
          if (!hasCalled('check_drift')) return respond([{ name: 'check_drift', args: {} }]);
          return respond([finish('s8')]);
        }

        return respond([finish('done')]);
      } catch (e) {
        console.error("Mock Error:", e);
        return respond([finish('error')]);
      }
    });
  });
  await new Promise<void>((resolve) => {
    mockServer.listen(0, '127.0.0.1', () => {
      mockPort = (mockServer.address() as any).port;
      resolve();
    });
  });
});

afterAll(() => mockServer.close());

describe('copperhead create E2E', () => {
  it('should run the pipeline from brief to final stage', async () => {
    currentRunDir = path.join(os.tmpdir(), 'copperhead-e2e-test-' + Date.now());
    fs.mkdirSync(currentRunDir, { recursive: true });
    
    fs.mkdirSync(path.join(currentRunDir, 'outputs'), { recursive: true });
    fs.mkdirSync(path.join(currentRunDir, 'firmware'), { recursive: true });
    
    const briefPath = path.join(currentRunDir, 'brief.md');
    fs.writeFileSync(briefPath, '# Test Brief\n\nA simple test board.');

    await execa('git', ['init'], { cwd: currentRunDir });
    await execa('git', ['config', 'user.name', 'Test Agent'], { cwd: currentRunDir });
    await execa('git', ['config', 'user.email', 'test@infero.ai'], { cwd: currentRunDir });
    await execa('git', ['add', '-A'], { cwd: currentRunDir });
    await execa('git', ['commit', '-m', 'initial commit'], { cwd: currentRunDir });

    try {
      const { stdout, stderr } = await execa('npx', ['tsx', path.resolve('src/cli.ts'), '--repo', currentRunDir, 'create', '--brief', briefPath, '--model', 'compat:mock'], {
        env: {
          COPPERHEAD_BASE_URL: `http://127.0.0.1:${mockPort}/v1`,
          COPPERHEAD_KICAD_CLI: process.env.COPPERHEAD_KICAD_CLI || '/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli',
          OPENAI_API_KEY: 'sk-mock-key',
          PATH: process.env.PATH
        },
        reject: false
      });
      
      expect(stdout).toContain('stage devplan');
    } finally {
      await fs.rm(currentRunDir, { recursive: true, force: true });
    }
  }, 120000);
});
