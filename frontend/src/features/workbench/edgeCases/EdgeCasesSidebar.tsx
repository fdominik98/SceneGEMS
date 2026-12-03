import { useCallback } from "react";
import { EdgeCasesSpecificationEditor } from "./EdgeCasesSpecificationEditor";
import { useEdgeCaseGenerationInputStore } from "./edgeCaseGenerationInputStore";
import { EDGE_CASES_EDITOR_ID } from "./edgeCaseGenerationModel";
import "./edgeCases.css";

/**
 * The right pane of the edge case generation page: the specification it generates, the
 * metamodel and the well-formedness constraints, kept per browser.
 */
export function EdgeCasesSidebar({ disabled = false }: { disabled?: boolean }) {
  const specification = useEdgeCaseGenerationInputStore((s) => s.specification);
  const label = useEdgeCaseGenerationInputStore((s) => s.specificationLabel);
  const editSpecification = useEdgeCaseGenerationInputStore((s) => s.editSpecification);
  const loadSpecification = useEdgeCaseGenerationInputStore((s) => s.loadSpecification);
  const setScope = useEdgeCaseGenerationInputStore((s) => s.setScope);
  // The control node's scope comes with its default only where no scope was entered yet.
  const takeDefaultScope = useCallback(
    (scope: string) => {
      if (useEdgeCaseGenerationInputStore.getState().scope.trim().length === 0) {
        setScope(scope);
      }
    },
    [setScope]
  );
  return (
    <aside className="right-pane scene-generation-sidebar edge-cases-sidebar" id={EDGE_CASES_EDITOR_ID} aria-label="Specification">
      <div className="scene-editor-panel">
        <h3>Metamodel and well-formedness constraints</h3>
        <p className="meta">
          The first part of a FEC specification: the classes and relations, the error constraints every scene must satisfy, and the lines that pin the own ship.
          Every model of it within the scope is one FEC.
        </p>
        <EdgeCasesSpecificationEditor
          value={specification}
          label={label}
          onEdit={editSpecification}
          onLoad={loadSpecification}
          onDefaultScope={takeDefaultScope}
          autoLoadDefault
          disabled={disabled}
        />
      </div>
    </aside>
  );
}
