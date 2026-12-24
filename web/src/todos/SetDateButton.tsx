// pattern: Imperative Shell
// What an undated todo has in place of a due chip: a button that opens the
// same date picker.
import type { IsoDate } from "../api/brands";
import { DatePicker } from "../components/DatePickerPopup";
import { PopoverButton } from "../components/PopoverButton";
import { useToday } from "../useToday";

export function SetDateButton({ onPick }: {
  onPick: (day: IsoDate | null) => void;
}) {
  const today = useToday();
  return (
    <PopoverButton dialog="due date" start="button" className="todo-unset"
                   name="Set date" label="Set date">
      {({ close }) => (
        <DatePicker kind="due" press="focusable" today={today} selected={null}
                    onPick={(day) => { close(); onPick(day); }} />
      )}
    </PopoverButton>
  );
}
