// Discord ephemeral responses are not normally delivered on the guild message
// gateway or history API. Reject the flag explicitly at every archive ingress
// as defense in depth before reading or projecting private message content.
export const isPrivateArchiveMessage = (message:{flags?:{bitfield?:number|bigint}|null}):boolean => {
  const bits=message.flags?.bitfield;
  return (typeof bits==='number' && (bits&64)!==0) || (typeof bits==='bigint' && (bits&64n)!==0n);
};
