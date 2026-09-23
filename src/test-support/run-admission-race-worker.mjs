import { contextForProject } from "../../dist/project-context.js";
import { admitGoalRun } from "../../dist/run-admission.js";

const [root, submissionId] = process.argv.slice(2);
const ctx = contextForProject("alpha", root);
process.send({ ready: true });
process.on("message", async (message) => {
  if (message !== "go") return;
  try {
    const result = await admitGoalRun(ctx, { goal: "  build a todo api  ", submissionId });
    process.send({ result: { created: result.created, runId: result.run.id,
      executionId: result.run.executionId } }, () => process.exit(0));
  } catch (error) {
    process.send({ error: String(error?.stack ?? error) }, () => process.exit(1));
  }
});
