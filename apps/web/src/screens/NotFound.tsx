import { ButtonLink } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { NotBuiltIcon } from "../components/icons";
import { PageHeader } from "../components/PageHeader";
import { routeTo } from "../lib/router";
import { PATHS } from "../routes";

/** An address that belongs to no screen, including one of a screen that is not built. */
export function NotFound() {
  return (
    <>
      <PageHeader title="Not found" />
      <div className="card">
        <div className="card__body">
          <EmptyState
            icon={<NotBuiltIcon />}
            line="This page does not exist"
            action={
              <ButtonLink variant="tertiary" {...routeTo(PATHS.home)}>
                Go to Home
              </ButtonLink>
            }
          />
        </div>
      </div>
    </>
  );
}
