import { describe, expect, it } from "vitest";
import { demoCommands, pickRepository } from "./repo-commands";

describe("pickRepository", () => {
  const repos = [{ fullName: "Sandbox/pipeheal-demo-node" }, { fullName: "Sandbox/other" }];

  it("finds a repository by its name, whatever the case", () => {
    expect(pickRepository(repos, " sandbox/PIPEHEAL-demo-node ")).toBe(repos[0]);
  });

  it("finds nothing for a name the organization doesn't have", () => {
    expect(pickRepository(repos, "sandbox/missing")).toBeNull();
  });
});

describe("demoCommands", () => {
  it("gives the node demo the commands local mode uses", () => {
    expect(demoCommands("node")).toMatchObject({
      commands: { typecheck: ["npm", "run", "typecheck"] },
      junitGlob: "reports/junit.xml",
    });
  });

  it("has nothing for a demo without a setup", () => {
    expect(demoCommands("python")).toBeNull();
    expect(demoCommands("ruby")).toBeNull();
  });
});
