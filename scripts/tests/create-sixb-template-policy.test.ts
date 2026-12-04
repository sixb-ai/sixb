import { describe, expect, test } from "bun:test"
import { createSixbTemplateDependencyErrors } from "../create-sixb-template-policy"
import type { PublishablePackage } from "../publishable-packages"

function stub(name: string, version: string): PublishablePackage {
  return {
    dir: `packages/${name.replace("@sixb/", "")}`,
    packageJson: { name, version },
  }
}

describe("create-sixb template dependency policy", () => {
  test("rejects only the stale package range", () => {
    // Regression proof: deriving every range from create-sixb cannot distinguish these two lines.
    // The compatible @sixb/ui range and the third-party react range pass.
    const errors = createSixbTemplateDependencyErrors(
      {
        dependencies: {
          "@sixb/core": "^0.1.0",
          "@sixb/ui": "^0.1.0",
          react: "^19.0.0",
        },
      },
      [stub("@sixb/core", "0.2.0"), stub("@sixb/ui", "0.1.4")]
    )

    expect(errors).toEqual([
      "create-sixb requires @sixb/core ^0.1.0, which does not accept the workspace " +
        "version 0.2.0. Update only that template range.",
    ])
  })

  // Reproduce: skip dependencies outside `@sixb/` again; a stale unscoped range passes.
  test("checks an unscoped workspace package's range too", () => {
    const errors = createSixbTemplateDependencyErrors({ dependencies: { sixb: "^0.2.0" } }, [
      stub("sixb", "0.3.0"),
    ])

    expect(errors).toEqual([
      "create-sixb requires sixb ^0.2.0, which does not accept the workspace version 0.3.0. " +
        "Update only that template range.",
    ])
  })

  test("rejects workspace packages that are not publishable", () => {
    const errors = createSixbTemplateDependencyErrors(
      { dependencies: { "@sixb/missing": "^0.1.0" } },
      []
    )

    expect(errors).toEqual(["create-sixb declares unknown workspace package @sixb/missing."])
  })
})
