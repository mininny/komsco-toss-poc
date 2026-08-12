import { pinnedRole, type Role } from '@chak/ui';
import { navigate } from './App.tsx';

/**
 * 역할 전환 — 시안 상단 바의 세그먼트 컨트롤.
 *
 * 시연자가 한 화면에서 사용자↔가맹점↔운영자를 오갈 때 쓴다. 떠 있는
 * 오버레이로 두면 좁은 화면에서 화면을 가리므로 상단 바의 일부로 배치한다.
 */
const ITEMS: [Role, string, string][] = [
  ['user', '/user', '사용자 앱'],
  ['merchant', '/merchant', '가맹점 앱'],
  ['admin', '/admin', '운영자 콘솔'],
];

export function RoleSwitch({ active }: { active: Role }) {
  // 역할별로 오리진이 분리된 배포에서는 전환할 곳이 없다
  if (pinnedRole()) return null;

  return (
    <div className="segmented" role="tablist" aria-label="화면 전환">
      {ITEMS.map(([r, href, label]) => (
        <a
          key={r}
          className="seg"
          role="tab"
          href={href}
          aria-selected={active === r}
          onClick={(e) => {
            e.preventDefault();
            navigate(href);
          }}
        >
          {label}
        </a>
      ))}
    </div>
  );
}
