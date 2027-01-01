/**
 * Plans a deploy of an Alchemy stack without Cloudflare credentials, to show that it builds, and prints the stack's name,
 * the plan's summary and how many resources it has as one line of JSON.
 *
 * `buildBackend` runs this file's text as `bun -e <text> <stack entrypoint> <stage>` in the backend's folder, with the offline
 * state store switched on (operations.ts), so that the backend's own `alchemy` and `effect` load its stack: a second copy of
 * either would not know the stack's services. It imports only those two, which every backend built with this abstract
 * installs. Without both arguments it prints why and exits 1, before Alchemist starts.
 */
import * as Alchemist from "alchemy/Alchemist";
import { Array as Arr, Console, Effect, Option, pipe } from "effect";

const isGiven = (argument: string): boolean => argument.length > 0;

/** Imports the stack and plans its deploy, printing what the build records. */
const planOffline = (input: { readonly entrypoint: string; readonly stage: string }) =>
  Effect.gen(function* () {
    const stack = yield* Alchemist.importStack(input.entrypoint);
    const plan = yield* Alchemist.plan({ stack, operation: "deploy", stage: input.stage, dev: true });
    yield* Console.log(JSON.stringify({ stackName: stack.stackName, summary: plan.summary, resourceCount: plan.resources.length }));
  });

const program = Effect.gen(function* () {
  const maybeArguments = Option.all({ entrypoint: Option.filter(Arr.get(process.argv, 1), isGiven), stage: Option.filter(Arr.get(process.argv, 2), isGiven) });
  if (Option.isNone(maybeArguments)) {
    yield* Console.error("Missing entrypoint or stage argument");
    return yield* Effect.sync(() => process.exit(1));
  }
  yield* pipe(planOffline(maybeArguments.value), Effect.scoped, Effect.provide(Alchemist.layer()));
});

await Effect.runPromise(program);
