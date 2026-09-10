/** Nominal typing distinguishes types that share a runtime representation. */
export type Brand<T, Name extends string> = T & { readonly __brand: Name };
