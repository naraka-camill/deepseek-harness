// The composer remains in ConversationRoot so switching out of the blank-draft
// phase does not remount its textarea.

import { useId } from 'react'
import type { ReactNode, Ref } from 'react'
import clsx from 'clsx'
import {
  IconAlarmClockOutlineRegular, IconChevronDownOutlineRegular, IconDataOutlineRegular,
  IconDeliverDocRegular, IconFolderCloseRegular, IconFolderOpenRegular, IconSearchOutlineRegular,
  IconSparkleRegular, KinworkLogo,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { workspaceTitleOf } from '@deepseek-ai/dsh-util-workspace-path'
import type { ConversationContentProps } from '../contract/slots.ts'
import css from './HeroShell.module.css'

/** The owner's locale seat type, passed to hero chrome as a plain prop. */
type HeroTranslate = ConversationContentProps['t']

const WORKBENCH_STARTERS = [
  {
    id: 'document',
    title: 'hero.starter.document.title',
    description: 'hero.starter.document.description',
    Icon: IconDeliverDocRegular,
  },
  {
    id: 'data',
    title: 'hero.starter.data.title',
    description: 'hero.starter.data.description',
    Icon: IconDataOutlineRegular,
  },
  {
    id: 'research',
    title: 'hero.starter.research.title',
    description: 'hero.starter.research.description',
    Icon: IconSearchOutlineRegular,
  },
  {
    id: 'automation',
    title: 'hero.starter.automation.title',
    description: 'hero.starter.automation.description',
    Icon: IconAlarmClockOutlineRegular,
  },
] as const

/**
 * Render the blank-home workbench shortcuts, each filling the composer with its worked task prompt.
 * @param props.t - Conversation translator.
 * @param props.onStart - Receives the complete localized prompt for the chosen task.
 * @returns the quick-start group.
 */
function WorkbenchStarters({ t, onStart }: { t: HeroTranslate; onStart: (prompt: string) => void }) {
  return (
    <div className={css.startersBlock}>
      <div className={css.startersLabel}>{t('hero.workbench.startLabel')}</div>
      <div className={css.starters}>
        {WORKBENCH_STARTERS.map(({ id, title, description, Icon }) => {
          const task = t(description)
          return (
            <button
              key={id}
              type="button"
              className={css.starter}
              onClick={() => { onStart(t('hero.starter.prompt', { description: task })) }}
            >
              <span className={css.starterIcon} aria-hidden="true"><Icon size={18} /></span>
              <span className={css.starterTitle}>{t(title)}</span>
              <span className={css.starterDescription}>{task}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/**
 * Basename label for the workspace chip (the shared derivation);
 * separator-only paths echo the raw cwd.
 * @param cwd - workspace directory path (non-empty).
 * @returns chip label.
 */
export function workspaceLabel(cwd: string): string {
  const base = workspaceTitleOf(cwd)
  return base !== '' ? base : cwd
}

/**
 * The workspace chip (folder + label + chevron), always interactive: before
 * the first message the workspace stays switchable — picking another one
 * moves the New Session flow to that workspace's blank session. Without a
 * label the chip renders its placeholder state: closed folder + the
 * "Choose workspace" call to action. Marks sit before the folder, inside the
 * same button, and their text starts the button's accessible name; without
 * marks the button is the same element it is without them.
 * @param props.label - chip label (see {@link workspaceLabel}); omitted → placeholder.
 * @param props.renderSlot - authorized renderer, which renders the marks inside the button.
 * @param props.marked - true while a mark is registered, which the caller derives; the button renders the list then.
 * @param props.menuOpen - menu expansion echo.
 * @param props.onClick - menu toggle.
 * @returns the chip button element.
 */
export function WorkspaceChip({ buttonRef, label, renderSlot, marked = false, menuOpen = false, onClick, t }: {
  buttonRef?: Ref<HTMLButtonElement>
  label?: string | undefined
  renderSlot: ConversationContentProps['renderSlot']
  marked?: boolean
  menuOpen?: boolean
  onClick?: () => void
  t: HeroTranslate
}) {
  const id = useId()
  const markId = `${id}-mark`
  return (
    <button
      ref={buttonRef}
      type="button"
      className={css.workspace}
      aria-label={t('hero.chooseWorkspace')}
      // The name reads the marks and then the button's own label; a list whose marks render nothing adds nothing.
      {...marked ? { id, 'aria-labelledby': `${markId} ${id}` } : {}}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      onClick={onClick}
    >
      {marked && <span id={markId} className={css.workspaceMarks}>{renderSlot('conversation.hero.workspace.mark', {})}</span>}
      {label === undefined
        ? <IconFolderCloseRegular className={css.folder} size={16} />
        : <IconFolderOpenRegular className={css.folder} size={16} />}
      <span className={css.workspaceLabel}>{label ?? t('hero.chooseWorkspace')}</span>
      <IconChevronDownOutlineRegular className={css.chevron} size={12} />
    </button>
  )
}

/** Hero chrome props. The workspace row rides the InputBar accessory hole, not here. */
export interface HeroShellProps {
  /** The owner's locale seat, passed down as a plain prop. */
  t: HeroTranslate
  /** Authorized renderer for the hero brand-mark and headline slots. */
  renderSlot: ConversationContentProps['renderSlot']
  /** Text shown instead of the default headline and preview badge. */
  headline?: string | undefined
  /** Fill the composer with a starter task; omitted hides the blank-home workbench shortcuts. */
  onStart?: ((prompt: string) => void) | undefined
  /**
   * True for the standalone, non-embedded home, whose default headline text passes through the headline slot while
   * the preview badge stays outside it; omitted, the text renders directly.
   */
  standalone?: boolean
  /** Overlay content after the stack (modals). */
  children?: ReactNode
}

/**
 * Render the hero chrome (headline only; no composer, no workspace row).
 * @param props - see {@link HeroShellProps}.
 * @returns the centered hero element tree.
 */
export function HeroShell({ t, renderSlot, headline, onStart, standalone = false, children }: HeroShellProps) {
  const workbench = standalone && headline === undefined && onStart !== undefined
  let title: ReactNode
  if (headline !== undefined) {
    title = <span>{headline}</span>
  } else {
    // Own element: keeps the headline text addressable apart from the badge.
    const defaultHeadline = <span>{t('hero.headline')}</span>
    title = standalone ? renderSlot('conversation.hero.headline', {}, { children: defaultHeadline }) : defaultHeadline
  }
  return (
    <div className={css.root}>
      <div className={clsx(css.stack, workbench && css.workbenchStack)}>
        {workbench && (
          <div className={css.eyebrow}>
            <span className={css.eyebrowIcon} aria-hidden="true"><IconSparkleRegular size={12} /></span>
            <span>{t('hero.workbench.eyebrow')}</span>
          </div>
        )}
        <div className={clsx(css.headline, workbench && css.workbenchHeadline)}>
          {/* Kinwork mark leading the headline, gap 10. */}
          <span className={css.brandMark}>
            {renderSlot('conversation.hero.brand.mark', { size: 34 }, {
              fallback: <KinworkLogo size={34} />,
            })}
          </span>
          <span className={css.titleGroup}>
            {title}
            {headline === undefined && <span className={css.previewBadge}>{t('hero.preview')}</span>}
          </span>
        </div>
        {workbench && <p className={css.subtitle}>{t('hero.workbench.subtitle')}</p>}
        {workbench && onStart !== undefined && <WorkbenchStarters t={t} onStart={onStart} />}
        <div className={css.body}>
          {/* The composer remains mounted outside this component. */}
        </div>
      </div>
      {children}
    </div>
  )
}
