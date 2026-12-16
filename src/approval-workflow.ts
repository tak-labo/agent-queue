import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { approvalFlow } from "./approval-flow.ts";
import type { ApprovalOutcome, ApprovalStep } from "./approval-flow.ts";
import type { Bindings, Message } from "./message.ts";

/** Waits for one operator decision on a proposal; see approvalFlow. */
export class ApprovalWorkflow extends WorkflowEntrypoint<Bindings, Message> {
  async run(event: WorkflowEvent<Message>, step: WorkflowStep): Promise<ApprovalOutcome> {
    return approvalFlow(event.payload, step as unknown as ApprovalStep, this.env);
  }
}
