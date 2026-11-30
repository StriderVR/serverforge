import React from 'react';

interface ToggleSwitchProps {
  id?: string;
  checked: boolean;
  disabled?: boolean;
  label: React.ReactNode;
  description?: React.ReactNode;
  onChange: (checked: boolean) => void;
  style?: React.CSSProperties;
}

/**
 * Accessible sliding pill switch (role="switch") styled with ServerForge's --accent token.
 */
export function ToggleSwitch({
  id,
  checked,
  disabled = false,
  label,
  description,
  onChange,
  style,
}: ToggleSwitchProps) {
  return (
    <label
      htmlFor={id}
      className={`toggle-switch ${disabled ? 'toggle-switch-disabled' : ''}`}
      style={style}
    >
      <span className="toggle-switch-control">
        <input
          id={id}
          type="checkbox"
          role="switch"
          aria-checked={checked}
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span className="toggle-switch-track" aria-hidden="true">
          <span className="toggle-switch-thumb" />
        </span>
      </span>
      <span className="toggle-switch-text">
        <span className="toggle-switch-label">{label}</span>
        {description && <span className="toggle-switch-desc">{description}</span>}
      </span>
    </label>
  );
}
