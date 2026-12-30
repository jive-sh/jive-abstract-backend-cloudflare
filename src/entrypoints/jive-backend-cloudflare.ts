import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Runtime, pipe } from "effect";
import { Cli } from "jive-abstract-library";
import { version } from "../../package.json";
import { cicd } from "../internal/commands/cicd";
import { CLI_CMD_NAME } from "../internal/common/constants";

const cli = Cli.make(CLI_CMD_NAME, { cicd });

BunRuntime.runMain(pipe(Cli.run(cli, { version }), Effect.provide(Cli.terminalLogger), Effect.provide(BunServices.layer)), {
  // Exit as soon as the command is done so idle HTTP keep-alive connections never stall a CI step.
  teardown: (exit, onExit) =>
    Runtime.defaultTeardown(exit, (code) => {
      onExit(code);
      process.exit(code);
    }),
});
