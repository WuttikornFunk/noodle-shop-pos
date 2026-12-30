// The shop's name and logo: the only place they are written. index.html gets
// the name through vite.config.ts. This is the invented shop of the portfolio
// demo; a real shop's brand goes here when the app is used for real.
// The project's own name, noodle-shop-pos, is separate.

export const SHOP_NAME = 'เส้นอ้วนข้าวอ้วน'
/** For places with little room (the installed app's name: T9.2 C3). */
export const SHOP_SHORT_NAME = 'เส้นอ้วน'
/** true = an invented shop: the app refuses to open on the real database (src/demo). */
export const SHOP_IS_FICTIONAL: boolean = true
/** A file in public/, with its size on the page. */
export const SHOP_LOGO = { src: '/brand/logo.svg', width: 148, height: 64 } as const
/** The shop's cartoon, alone: a square drawing in public/. */
export const SHOP_MASCOT = '/brand/mascot.svg'
