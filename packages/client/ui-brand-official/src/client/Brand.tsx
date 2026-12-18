import { KinworkLogo, KinworkWordmark } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the Kinwork mark with the presentation requested by its host surface.
 * @param props - Host-supplied mark presentation.
 * @returns the Kinwork mark.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return <KinworkLogo size={size} />
}

/**
 * Render the Kinwork name artwork without its independently slotted mark.
 * @returns the Kinwork name wordmark.
 */
export function OfficialBrandName() {
  return <KinworkWordmark includeMark={false} />
}
