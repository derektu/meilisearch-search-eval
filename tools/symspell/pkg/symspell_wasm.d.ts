/* tslint:disable */
/* eslint-disable */

export class Corrector {
    free(): void;
    [Symbol.dispose](): void;
    load_bigrams(lines: string): void;
    load_terms(lines: string): void;
    lookup_compound(input: string): string;
    static memory_bytes(): number;
    neighbors(term: string, max_edit_distance: number): string;
    constructor(max_edit_distance: number, prefix_length: number);
}

export class SymSpell {
    free(): void;
    [Symbol.dispose](): void;
    load_bigram_dictionary(input: Uint8Array | number[], args: any): void;
    load_dictionary(input: Uint8Array | number[], args: any): void;
    lookup(input: string, verbosity: number, max_edit_distance: number): any[];
    lookup_compound(input: string, edit_distance: number): any[];
    constructor(parameters: any);
    word_segmentation(input: string, max_edit_distance: number): any;
}
