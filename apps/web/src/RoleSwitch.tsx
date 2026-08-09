import type { Role } from '@chak/ui';
import { navigate } from './App.tsx';

/**
 * 역할 전환 — 앱 셸 헤더의 우측 슬롯에 들어간다.
 *
 * 시연자가 한 화면에서 사용자↔가맹점↔운영자를 오갈 때 쓴다. 떠 있는
 * 오버레이로 두면 좁은 화면에서 헤더나 탭바를 가리므로 헤더의 일부로 배치한다.
 */
const ITEMS: [Role, string, string, string][] = [
  ['user', '/user', '사용자', '👛'],
  ['merchant', '/merchant', '가맹점', '🏪'],
  ['admin', '/admin', '운영자', '🏛'],
];

export function RoleSwitch({ active }: { active: Role }) {
  return (
    <nav className="shell-nav">
      {ITEMS.map(([r, href, label, emoji]) => (
        <a
          key={r}
          href={href}
          data-on={active === r}
          title={label}
          onClick={(e) => {
            e.preventDefault();
            navigate(href);
          }}
        >
          <span className="full">{label}</span>
          <span className="abbr" aria-hidden>
            {emoji}
          </span>
        </a>
      ))}
    </nav>
  );
}
