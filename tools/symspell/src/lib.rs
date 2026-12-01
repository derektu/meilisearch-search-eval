use symspell::{SymSpell, SymSpellBuilder, UnicodeStringStrategy, Verbosity};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct Corrector {
    symspell: SymSpell<UnicodeStringStrategy>,
    max_edit_distance: i64,
}

#[wasm_bindgen]
impl Corrector {
    #[wasm_bindgen(constructor)]
    pub fn new(max_edit_distance: i32, prefix_length: i32) -> Result<Corrector, JsValue> {
        let symspell = SymSpellBuilder::default()
            .max_dictionary_edit_distance(max_edit_distance as i64)
            .prefix_length(prefix_length as i64)
            .count_threshold(1)
            .build()
            .map_err(|e| JsValue::from(e.to_string()))?;
        Ok(Corrector { symspell, max_edit_distance: max_edit_distance as i64 })
    }

    pub fn load_terms(&mut self, lines: &str) {
        for line in lines.lines() {
            self.symspell.load_dictionary_line(line, 0, 1, " ");
        }
    }

    pub fn load_bigrams(&mut self, lines: &str) {
        for line in lines.lines() {
            self.symspell.load_bigram_dictionary_line(line, 0, 2, " ");
        }
    }

    pub fn lookup_compound(&self, input: &str) -> String {
        self.symspell
            .lookup_compound(input, self.max_edit_distance)
            .into_iter()
            .next()
            .map(|s| s.term)
            .unwrap_or_default()
    }

    pub fn neighbors(&self, term: &str, max_edit_distance: i32) -> String {
        self.symspell
            .lookup(term, Verbosity::All, max_edit_distance as i64)
            .into_iter()
            .map(|s| format!("{} {} {}", s.term, s.distance, s.count))
            .collect::<Vec<_>>()
            .join("\n")
    }

    pub fn memory_bytes() -> usize {
        core::arch::wasm32::memory_size(0) * 65536
    }
}
