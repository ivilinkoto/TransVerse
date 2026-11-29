import { redirect } from 'next/navigation';

/** 1.2.2's start page, replaced by „Игри и награди“ in 1.3.2 „Просто“: old links and bookmarks lead there. */
export default function OldStartPage() {
  redirect('/game/play');
}
