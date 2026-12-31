import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Option, Runtime, pipe } from "effect";
import { Cli, runDevServer } from "jive-abstract-library";
import { version } from "../../package.json";
import { cicd } from "../internal/commands/cicd";
import { CLI_CMD_NAME } from "../internal/common/constants";
import { PackageJsonSchema } from "../internal/public/manifest";

const cli = Cli.make(CLI_CMD_NAME, {
  cicd,
  dev: Cli.command({
    description: "watch this Cloudflare backend package and keep its generated package.schema.json current while you work",
    flags: {},
    *run() {
      yield* Effect.promise(() => runDevServer({ genPackageJsonSchema: Effect.succeed(PackageJsonSchema), maybeWatchPaths: Option.none() }));
    },
  }),
});

BunRuntime.runMain(pipe(Cli.run(cli, { version }), Effect.provide(Cli.terminalLogger), Effect.provide(BunServices.layer)), {
  // Exit as soon as the command is done so idle HTTP keep-alive connections never stall a CI step.
  teardown: (exit, onExit) =>
    Runtime.defaultTeardown(exit, (code) => {
      onExit(code);
      process.exit(code);
    }),
});
