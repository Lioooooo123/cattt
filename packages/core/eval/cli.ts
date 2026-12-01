import { cases } from "./suite";
let passed = 0;
for (const [label, check] of Object.entries(cases)) {
  try {
    check();
    console.log("PASS", label);
    passed++;
  } catch (error) {
    console.error("FAIL", label, error);
    process.exitCode = 1;
  }
}
console.log(passed + "/" + Object.keys(cases).length);
