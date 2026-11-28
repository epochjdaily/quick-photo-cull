const icons = {
  folder: <path d="M3 6.5a2 2 0 0 1 2-2h4.2l2.1 2.3H19a2 2 0 0 1 2 2v8.7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  left: <path d="M20 12H4m7-7-7 7 7 7" />,
  right: <path d="M4 12h16m-7-7 7 7-7 7" />,
  star: <path d="m12 3 2.7 5.6 6.3.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.5l6.3-.9Z" />,
  trash: <><path d="M3 6h18M9 6V3.5h6V6M5.5 6l1 14h11l1-14M10 10v6m4-6v6" /></>,
  fit: <path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5" />,
  keyboard: <><rect x="2" y="5" width="20" height="14" rx="2" /><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16h8" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M11 2h2l1 3 2 .9 2.9-1.3 1.4 1.4L19 9l.9 2 3.1 1v2l-3.1 1-.9 2 1.3 2.9-1.4 1.4L16 20l-2 .9-1 3h-2l-1-3L8 20l-2.9 1.3-1.4-1.4L5 17l-.9-2L1 14v-2l3.1-1L5 9 3.7 6l1.4-1.4L8 5.9l2-.9Z" transform="translate(1.7 .4) scale(.86)" /></>,
  image: <><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="8.5" cy="9" r="1.5" /><path d="m21 16-5-5-5 5-2.5-2.5L3 19" /></>,
  warning: <><path d="m12 3 9.5 17h-19L12 3Z" /><path d="M12 9v4m0 3h.01" /></>,
  check: <path d="m5 12 4.5 4.5L19 7" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  edit: <><path d="m14 5 5 5M4 20l4.5-1 12-12a1.4 1.4 0 0 0 0-2l-1.5-1.5a1.4 1.4 0 0 0-2 0l-12 12L4 20Z" /></>,
}

export function Icon({ name, size = 20, filled = false }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size}
      fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" className="icon">
      {icons[name]}
    </svg>
  )
}
