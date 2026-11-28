import { Trans, useLingui } from "@lingui/react/macro";
import { BlurText, Reveal, Wordmark } from "@unibot/ui-web";
import { Link, useNavigate } from "react-router-dom";
import { WindowChrome } from "./WindowChrome";

export function WelcomePage() {
  const { t } = useLingui();
  const navigate = useNavigate();
  return (
    <div className="flex min-h-full flex-col bg-background" data-unibot-surface="welcome">
      <div className="app-drag flex gap-2 px-5 py-[18px]">
        <WindowChrome />
      </div>
      <main className="flex flex-1 flex-col items-center justify-center gap-11 px-5 pb-[90px]">
        <h1 className="flex items-center">
          <Wordmark
            className="gap-[18px] sm:gap-[26px]"
            markClassName="h-16 sm:h-[88px]"
            textClassName="text-[56px] font-normal tracking-[-0.03em] sm:text-[76px]"
          />
        </h1>
        <p className="max-w-[600px] text-center text-[27px] leading-[1.4] text-foreground/75">
          <BlurText
            text={t`Your team of always-on agents that you can give real work to.`}
            delay={180}
          />
        </p>
        <Reveal delay={520} className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => navigate("/sign-up")}
            className="app-no-drag rounded-full bg-brand px-[34px] py-[15px] text-[19px] font-medium text-brand-foreground transition hover:opacity-90"
          >
            <Trans>Sign up</Trans>
            <span aria-hidden="true">&nbsp;&nbsp;→</span>
          </button>
          <Link
            to="/sign-in"
            className="app-no-drag rounded-full px-[34px] py-[15px] text-[19px] text-foreground/75 transition hover:text-foreground"
          >
            <Trans>Sign in</Trans>
          </Link>
        </Reveal>
      </main>
    </div>
  );
}
