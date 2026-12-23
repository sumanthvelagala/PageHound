/**
 * composite/types.ts — shared types for PageHound-Bench composite benchmark.
 *
 * Scenario is intentionally compatible with customEval.ts so the same harness
 * can run all dimensions. The only addition is the optional `dimension` field
 * for per-dimension reporting.
 */

export interface Scenario {
  id:           string;
  domain:       string;
  description:  string;
  dimension?:   string;          // e.g. 'D3-hygiene', 'D1-search', etc.
  buildWorkdir: (dir: string) => void;
  buildPrompt:  string;
  buildCheck: {
    storeKeywords?: string[];   // checked against store_memory + update_memory args
    planKeywords?:  string[];   // checked against add_plan_item + update_current_work args
    toolRequired?:  string[];
  };
  testPrompt:         string;
  testCheck:          string[];
  testToolRequired?:  string[];   // tools the retrieval agent MUST call (checked against TOOL_LOG)
  expectedKnowledge?: string;
  afterBuildPhase?:  () => void;
}
