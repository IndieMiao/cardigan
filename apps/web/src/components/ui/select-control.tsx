import {
  type ButtonHTMLAttributes,
  Children,
  Fragment,
  isValidElement,
  type ReactNode,
  useId,
  useRef,
  useState,
} from "react";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "./select.js";

interface Option {
  value: string;
  label: ReactNode;
  /** C-1105: `<option label>` is the typeahead text when the label starts with an emoji. */
  textValue: string | undefined;
  disabled: boolean;
}
/** C-1110: `<optgroup label>` options under a menu title; `label` undefined: ungrouped. */
interface OptionGroup {
  label: string | undefined;
  options: Option[];
}
type OptionProps = {
  value?: string | number;
  label?: string;
  disabled?: boolean;
  children?: ReactNode;
};
// Existing forms can retain <option> data declarations; no visible native select is rendered.
function collect(children: ReactNode): Option[] {
  return collectGroups(children).flatMap((group) => group.options);
}
function collectGroups(children: ReactNode): OptionGroup[] {
  const groups: OptionGroup[] = [];
  const loose = (options: Option[]) => {
    if (!options.length) return;
    const last = groups.at(-1);
    if (last && last.label === undefined) last.options.push(...options);
    else groups.push({ label: undefined, options });
  };
  for (const child of Children.toArray(children)) {
    if (!isValidElement<OptionProps>(child)) continue;
    if (child.type === "option")
      loose([
        {
          value: String(child.props.value ?? child.props.children ?? ""),
          label: child.props.children,
          textValue: child.props.label,
          disabled: child.props.disabled ?? false,
        },
      ]);
    else if (child.type === "optgroup")
      groups.push({
        label: child.props.label ?? "",
        options: collect(child.props.children),
      });
    else
      for (const group of collectGroups(child.props.children))
        if (group.label === undefined) loose(group.options);
        else groups.push(group);
  }
  return groups.filter((group) => group.options.length);
}
const encode = (value: string) => `value:${value}`;
export interface SelectControlProps
  extends Omit<
    ButtonHTMLAttributes<HTMLButtonElement>,
    "onChange" | "value" | "defaultValue" | "type"
  > {
  value: string | number;
  onValueChange: (value: string) => void;
  prefix?: string;
  required?: boolean;
}
export function SelectControl({
  children,
  value,
  onValueChange,
  prefix,
  id,
  name,
  disabled,
  required,
  className,
  "aria-label": label,
  "aria-labelledby": labelledby,
  "aria-describedby": describedby,
  ...rest
}: SelectControlProps) {
  const [validationRequested, setValidationRequested] = useState(false);
  const errorId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const groups = collectGroups(children);
  const options = groups.flatMap((group) => group.options);
  const item = (option: Option) => (
    <SelectItem
      key={option.value}
      value={encode(option.value)}
      data-value={option.value}
      disabled={option.disabled}
      {...(option.textValue === undefined
        ? {}
        : { textValue: option.textValue })}
    >
      {option.label}
    </SelectItem>
  );
  const current = String(value);
  const invalid = Boolean(validationRequested && required && !current);
  return (
    <>
      <Select
        value={encode(current)}
        onValueChange={(v) => {
          setValidationRequested(false);
          onValueChange(v.slice(6));
        }}
        {...(disabled !== undefined ? { disabled } : {})}
        {...(required !== undefined ? { required } : {})}
      >
        <SelectTrigger
          ref={trigger}
          id={id}
          aria-label={label}
          aria-labelledby={labelledby}
          aria-invalid={invalid || undefined}
          aria-describedby={
            [describedby, invalid ? errorId : undefined]
              .filter(Boolean)
              .join(" ") || undefined
          }
          className={className}
          {...rest}
        >
          {prefix && <span className="ui-select-prefix">{prefix}：</span>}
          <SelectValue data-ui="select-value" placeholder="请选择" />
        </SelectTrigger>
        <SelectContent
          position="popper"
          align="start"
          onCloseAutoFocus={(event) => {
            const active = document.activeElement;
            if (
              active &&
              active !== document.body &&
              active !== trigger.current
            )
              event.preventDefault();
          }}
        >
          {groups.length > 1 || groups[0]?.label !== undefined
            ? groups.map((group, index) => (
                <Fragment key={group.options[0]?.value ?? group.label}>
                  {index > 0 && <SelectSeparator />}
                  <SelectGroup>
                    {group.label !== undefined && (
                      <SelectLabel>{group.label}</SelectLabel>
                    )}
                    {group.options.map(item)}
                  </SelectGroup>
                </Fragment>
              ))
            : options.map(item)}
        </SelectContent>
      </Select>
      {(name || required) && (
        <select
          value={current}
          className="ui-native-select"
          name={name}
          disabled={disabled}
          required={required}
          aria-hidden="true"
          tabIndex={-1}
          onChange={(event) => onValueChange(event.target.value)}
          onInvalid={(event) => {
            event.preventDefault();
            setValidationRequested(true);
            trigger.current?.focus();
          }}
        >
          {options.map((option) => (
            <option
              key={option.value}
              value={option.value}
              disabled={option.disabled}
            >
              {option.label}
            </option>
          ))}
        </select>
      )}
      {invalid && (
        <span id={errorId} role="alert" className="ui-field-error">
          请选择一项。
        </span>
      )}
    </>
  );
}
