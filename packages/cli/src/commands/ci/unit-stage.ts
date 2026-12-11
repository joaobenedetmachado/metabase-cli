import { performance } from "node:perf_hooks";

import type { MetabaseClient } from "@metabase/client/client";
import type { EidTranslateEntry } from "@metabase/client/domain/eid-translation";
import { InternalError } from "@metabase/client/errors";
import type { TransformTest, TransformTestRunResult } from "@metabase/client/domain/transform-test";

import type {
  CheckedTransform,
  CheckOutcome,
  CiStage,
  CiWarning,
  StageSkip,
  StageStop,
} from "../../core/ci-events";
import {
  type CiRefusal,
  type TransformRequest,
  type UnitFailure,
  connectStop,
  instanceListStop,
  INVALID_ENTITY_ID,
  lookupStop,
  NO_TESTS_ON_INSTANCE,
  testVerdict,
  TRANSFORM_NOT_ON_INSTANCE,
  transformFailure,
} from "../../core/ci-unit";
import { interruptSignal } from "../../runtime/interrupt";

interface FoundTransform {
  kind: "found";
  id: number;
}

interface MissingTransform {
  kind: "not-found" | "invalid-entity-id";
}

type TransformLookup = FoundTransform | MissingTransform;

interface TestRunPort {
  runTest: (testId: number) => Promise<TransformTestRunResult>;
  nowMs: () => number;
}

export interface UnitStagePort extends TestRunPort {
  lookUpTransforms: (entityIds: readonly string[]) => Promise<ReadonlyMap<string, TransformLookup>>;
  readTransform: (transformId: number) => Promise<void>;
  listTests: (transformId: number) => Promise<readonly TransformTest[]>;
}

interface InstanceUnitPort extends TestRunPort {
  listAllTests: () => Promise<readonly TransformTest[]>;
  transformNames: () => Promise<ReadonlyMap<number, string>>;
}

type ClientPort = UnitStagePort & InstanceUnitPort;

// One transform test is a single synchronous request; this bounds how long the CLI waits for it.
const TEST_TIMEOUT_MS = 120_000;
const OK_STATUS = "ok";

const LOOKUP_KIND_BY_STATUS: ReadonlyMap<string, MissingTransform["kind"]> = new Map([
  ["not-found", "not-found"],
  ["invalid-format", "invalid-entity-id"],
]);

// The server answers every entity id it was asked about, as `ok` with an id, `not-found` or
// `invalid-format`; anything else breaks its contract.
function transformLookup(entityId: string, entry: EidTranslateEntry | undefined): TransformLookup {
  if (entry?.status === OK_STATUS && entry.id !== undefined) {
    return { kind: "found", id: entry.id };
  }
  const kind = entry === undefined ? undefined : LOOKUP_KIND_BY_STATUS.get(entry.status);
  if (kind === undefined) {
    throw new InternalError(
      `eid translation answered ${entityId} with ${JSON.stringify(entry ?? null)}`,
    );
  }
  return { kind };
}

export function clientPort(client: MetabaseClient): ClientPort {
  return {
    lookUpTransforms: async (entityIds) => {
      const result = await client.eidTranslation.translate(
        { entity_ids: { transform: [...entityIds] } },
        { signal: interruptSignal },
      );
      const lookups = new Map<string, TransformLookup>();
      for (const entityId of entityIds) {
        lookups.set(entityId, transformLookup(entityId, result.entity_ids[entityId]));
      }
      return lookups;
    },
    readTransform: async (transformId) => {
      await client.transform.get(transformId, { signal: interruptSignal });
    },
    listTests: async (transformId) => {
      const tests = await client.transformTest.list(
        { "transform-id": transformId },
        { signal: interruptSignal },
      );
      return tests.data;
    },
    listAllTests: async () => {
      const tests = await client.transformTest.list({}, { signal: interruptSignal });
      return tests.data;
    },
    transformNames: async () => {
      const transforms = await client.transform.list({ signal: interruptSignal });
      return new Map(transforms.data.map((transform) => [transform.id, transform.name]));
    },
    runTest: (testId) =>
      client.transformTest.run(testId, { timeoutMs: TEST_TIMEOUT_MS, signal: interruptSignal }),
    nowMs: () => performance.now(),
  };
}

// For a check on a whole transform, `check.id` is its entity_id; for a test run, the test's id.
const MISSING_TRANSFORM_DETAIL: Record<MissingTransform["kind"], CiRefusal> = {
  "not-found": TRANSFORM_NOT_ON_INSTANCE,
  "invalid-entity-id": INVALID_ENTITY_ID,
};

interface Settled<T> {
  kind: "settled";
  value: T;
}

// A failure the stage cannot report, a bug or an interrupt, is rethrown.
async function attempt<T>(
  request: TransformRequest,
  call: () => Promise<T>,
): Promise<Settled<T> | UnitFailure> {
  try {
    return { kind: "settled", value: await call() };
  } catch (error) {
    const failure = transformFailure(error, request);
    if (failure === null) {
      throw error;
    }
    return failure;
  }
}

interface Stopped<S> {
  kind: "stopped";
  stop: S;
}

async function stageStep<T, S extends StageStop | StageSkip>(
  call: () => Promise<T>,
  toStop: (error: unknown) => S | null,
): Promise<Settled<T> | Stopped<S>> {
  try {
    return { kind: "settled", value: await call() };
  } catch (error) {
    const stop = toStop(error);
    if (stop === null) {
      throw error;
    }
    return { kind: "stopped", stop };
  }
}

const TESTS_NOT_RUN = "the transform tests did not run";

function connectStep<P>(connect: () => Promise<P>): Promise<Settled<P> | Stopped<StageStop>> {
  return stageStep(connect, (error) => connectStop(error, TESTS_NOT_RUN));
}

type Report = (check: CheckOutcome) => void;

// Reports a failure that costs one check, and answers the stop of one that ends the stage.
function reportFailure(
  failure: UnitFailure,
  check: CheckOutcome["check"],
  ms: number,
  report: Report,
): StageStop | null {
  if (failure.kind === "stop") {
    return failure.stop;
  }
  report({ check, verdict: failure.verdict, warnings: [], ms, detail: failure.detail });
  return null;
}

async function checkTransform(
  transform: CheckedTransform,
  transformId: number,
  untestedInBranch: boolean,
  port: UnitStagePort,
  report: Report,
): Promise<StageStop | null> {
  const transformCheck = {
    kind: "transform-test" as const,
    id: transform.entity_id,
    label: transform.name,
  };
  const started = port.nowMs();
  // The test list leaves out the tests the CI identity cannot read, so the transform is read first:
  // once that succeeds, an empty list means the transform has no tests, rather than hidden ones.
  const read = await attempt("read", () => port.readTransform(transformId));
  if (read.kind !== "settled") {
    return reportFailure(read, transformCheck, port.nowMs() - started, report);
  }
  const tests = await attempt("list", () => port.listTests(transformId));
  if (tests.kind !== "settled") {
    return reportFailure(tests, transformCheck, port.nowMs() - started, report);
  }
  // A test the branch holds but the instance does not list cannot run; a transform neither tests
  // reports nothing.
  if (tests.value.length === 0 && !untestedInBranch) {
    report({
      check: transformCheck,
      verdict: "refused",
      warnings: [],
      ms: port.nowMs() - started,
      detail: NO_TESTS_ON_INSTANCE,
    });
    return null;
  }
  const toRun = tests.value
    .toSorted((a, b) => a.id - b.id)
    .map((test) => ({ id: test.id, label: `${transform.name}: ${test.name}` }));
  return runTests(toRun, port, report);
}

interface TestToRun {
  id: number;
  label: string;
}

async function runTests(
  tests: readonly TestToRun[],
  port: TestRunPort,
  report: Report,
): Promise<StageStop | null> {
  for (const test of tests) {
    const check = { kind: "transform-test" as const, id: String(test.id), label: test.label };
    const runStarted = port.nowMs();
    const run = await attempt("run", () => port.runTest(test.id));
    const ms = port.nowMs() - runStarted;
    if (run.kind === "settled") {
      report({ check, verdict: testVerdict(run.value), warnings: [], ms, detail: run.value });
      continue;
    }
    const stop = reportFailure(run, check, ms, report);
    if (stop !== null) {
      return stop;
    }
  }
  return null;
}

// The stage connects only when it runs, so a missing credential ends the stage, not the job.
export function unitStage(
  checked: readonly CheckedTransform[],
  untestedInBranch: ReadonlySet<string>,
  connect: () => Promise<UnitStagePort>,
): CiStage {
  return {
    name: "unit",
    run: async (report) => {
      const connected = await connectStep(connect);
      if (connected.kind === "stopped") {
        return connected.stop;
      }
      const port = connected.value;
      const entityIds = checked.map((transform) => transform.entity_id);
      const lookups = await stageStep(() => port.lookUpTransforms(entityIds), lookupStop);
      if (lookups.kind === "stopped") {
        return lookups.stop;
      }
      for (const transform of checked) {
        const lookup = lookups.value.get(transform.entity_id);
        if (lookup === undefined) {
          throw new InternalError(`no lookup for transform ${transform.entity_id}`);
        }
        if (lookup.kind !== "found") {
          report({
            check: { kind: "transform-test", id: transform.entity_id, label: transform.name },
            verdict: "refused",
            warnings: [],
            ms: 0,
            detail: MISSING_TRANSFORM_DETAIL[lookup.kind],
          });
          continue;
        }
        const untested = untestedInBranch.has(transform.entity_id);
        const stop = await checkTransform(transform, lookup.id, untested, port, report);
        if (stop !== null) {
          return stop;
        }
      }
      return null;
    },
  };
}

// A test whose transform the transform list lacks, such as one deleted between the two requests,
// is labelled by the transform's id, as is every test when `names` is null because the list failed.
function instanceTestsToRun(
  tests: readonly TransformTest[],
  names: ReadonlyMap<number, string> | null,
): TestToRun[] {
  return tests
    .toSorted((a, b) => a.transform_id - b.transform_id || a.id - b.id)
    .map((test) => {
      const transform = names?.get(test.transform_id) ?? `transform ${test.transform_id}`;
      return { id: test.id, label: `${transform}: ${test.name}` };
    });
}

const TRANSFORM_NAMES_UNAVAILABLE = "transform-names-unavailable";

function transformNamesUnavailable(failure: CiRefusal): CiWarning {
  return {
    code: TRANSFORM_NAMES_UNAVAILABLE,
    message: `the transform list failed, so each test is labelled by its transform's id: (${failure.error_code}) ${failure.message}`,
  };
}

// Every transform test on the instance that the credential can read; the list leaves out the rest.
// A failure of the test list ends the stage, or skips it on a server without transform testing.
// The transform list only names the checks, so a failure of it that the test runs would not repeat
// costs the names alone: every test still runs, and the first check carries one warning for them all.
export function instanceUnitStage(connect: () => Promise<InstanceUnitPort>): CiStage {
  return {
    name: "unit",
    run: async (report) => {
      const connected = await connectStep(connect);
      if (connected.kind === "stopped") {
        return connected.stop;
      }
      const port = connected.value;
      const tests = await stageStep(() => port.listAllTests(), instanceListStop);
      if (tests.kind === "stopped") {
        return tests.stop;
      }
      if (tests.value.length === 0) {
        return null;
      }
      const names = await attempt("list", () => port.transformNames());
      if (names.kind === "settled") {
        return runTests(instanceTestsToRun(tests.value, names.value), port, report);
      }
      if (names.kind === "stop") {
        return names.stop;
      }
      const warning = transformNamesUnavailable(names.detail);
      let warned = false;
      const reportWarned: Report = (check) => {
        if (warned) {
          report(check);
          return;
        }
        warned = true;
        report({ ...check, warnings: [...check.warnings, warning] });
      };
      return runTests(instanceTestsToRun(tests.value, null), port, reportWarned);
    },
  };
}
