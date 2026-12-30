import { SHOP_MASCOT } from '../brand'

/** "น้ำแข็ง ผักสด ฟรี": on top of the customer's first category, scrolled with the dishes. */
export function FreeBanner() {
  return (
    <div className="cm-free-banner">
      <span className="cm-free-shapes" aria-hidden="true" />
      <img className="cm-free-mascot" src={SHOP_MASCOT} alt="" width={112} height={112} />
      <p>
        <strong>น้ำแข็ง ผักสด ฟรี</strong>
        <span>บริการตัวเองได้เลย</span>
      </p>
    </div>
  )
}
