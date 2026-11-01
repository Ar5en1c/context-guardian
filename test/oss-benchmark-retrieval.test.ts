import { describe, expect, it } from 'vitest';
import { getScenarioById } from '../benchmark/oss/scenarios.js';
import { scoreRetrievalArm } from '../benchmark/oss/retrieval.js';

async function runScenario(id: string) {
  const scenario = getScenarioById(id);
  if (!scenario) throw new Error(`Missing scenario: ${id}`);
  const { task, rawContext, groundTruth } = scenario.generate(1337);
  const [full, lite, flat] = await Promise.all([
    scoreRetrievalArm({ arm: 'context_guardian_full', task, rawContext, groundTruth }),
    scoreRetrievalArm({ arm: 'context_guardian_lite', task, rawContext, groundTruth }),
    scoreRetrievalArm({ arm: 'flat_keyword', task, rawContext, groundTruth }),
  ]);
  return { full, lite, flat };
}

describe('OSS benchmark retrieval arms', () => {
  it('full and lite retrieval do not fall behind flat keyword mode on large noisy auth', async () => {
    const { full, lite, flat } = await runScenario('large-noisy-auth');
    expect(full.hitRate).toBeGreaterThanOrEqual(flat.hitRate);
    expect(lite.hitRate).toBeGreaterThanOrEqual(flat.hitRate);
  });

  it('full and lite retrieval recover the API migration fact block', async () => {
    const { full, lite, flat } = await runScenario('large-api-migration');
    expect(full.hitRate).toBe(1);
    expect(lite.hitRate).toBe(1);
    expect(full.hitRate).toBeGreaterThanOrEqual(flat.hitRate);
  });

  it('full and lite retrieval recover the mixed performance report facts', async () => {
    const { full, lite, flat } = await runScenario('large-mixed-data');
    expect(full.hitRate).toBe(1);
    expect(lite.hitRate).toBe(1);
    expect(full.hitRate).toBeGreaterThanOrEqual(flat.hitRate);
  });

  it('full and lite retrieval recover the queue test failure in CI output', async () => {
    const { full, lite, flat } = await runScenario('huge-ci-failure');
    expect(full.hitRate).toBe(1);
    expect(lite.hitRate).toBe(1);
    expect(full.hitRate).toBeGreaterThanOrEqual(flat.hitRate);
  });

  it('serena arm reports unavailable without SERENA_MCP_URL', async () => {
    const scenario = getScenarioById('large-noisy-auth');
    if (!scenario) throw new Error('Missing scenario');
    const { task, rawContext, groundTruth } = scenario.generate(2026);

    const serena = await scoreRetrievalArm({
      arm: 'serena_actual',
      task,
      rawContext,
      groundTruth,
      serenaMcpUrl: '',
    });

    expect(serena.available).toBe(false);
    expect(serena.note).toContain('SERENA_MCP_URL');
  });

  it('repomix arm executes and returns scored retrieval output', async () => {
    const scenario = getScenarioById('small-focused-config');
    if (!scenario) throw new Error('Missing scenario');
    const { task, rawContext, groundTruth } = scenario.generate(2027);

    const repomix = await scoreRetrievalArm({
      arm: 'repomix_actual',
      task,
      rawContext,
      groundTruth,
    });

    expect(repomix.arm).toBe('repomix_actual');
    expect(repomix.questions.length).toBe(groundTruth.length);
    if (repomix.available) {
      expect(repomix.hitRate).toBeGreaterThanOrEqual(0);
    } else {
      expect(repomix.note).toBeTruthy();
    }
  });
});
