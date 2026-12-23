import { screen } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';

/** Picks a language, by the name it has in the list, in the language control of the page. */
export async function chooseLanguage(user: UserEvent, name: string): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: /^(Language|Ngôn ngữ|言語|언어)$/ }));
  await user.click(await screen.findByRole('option', { name }));
}
