// Browser-process origin transport; keep the versioned keys aligned with PasswordAutofillPolicy.
export function autofillText(value) {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim();
}

export function autofillSource(value) {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "");
}

export function applyAutofillFullOrigin(edit, replaceOnce) {
  // Normalisation is confined to anchor matching: replaceOnce validates the
  // stripped triple (exactly-once anchor), then the replacement is spliced
  // into the original bytes so unrelated invisible characters elsewhere in
  // the file survive byte-for-byte.
  const plainReplace = (source, oldText, newText, label) => {
    const strippedSource = autofillSource(source);
    const strippedOld = autofillSource(oldText);
    const strippedNew = autofillSource(newText);
    const replaced = replaceOnce(strippedSource, strippedOld, strippedNew, autofillText(label));
    const at = strippedSource.indexOf(strippedOld);
    if (at < 0) return replaced;
    const kept = new Map();
    let offset = 0;
    let strippedOffset = 0;
    for (const character of source) {
      if (autofillSource(character) !== "") {
        for (let unit = 0; unit < character.length; unit += 1) kept.set(strippedOffset + unit, [offset, character.length]);
        strippedOffset += character.length;
      }
      offset += character.length;
    }
    const start = kept.get(at)?.[0];
    const last = kept.get(at + strippedOld.length - 1);
    if (start === undefined || last === undefined) return replaced;
    return source.slice(0, start) + strippedNew + source.slice(last[0] + last[1]);
  };
  const plainEdit = (path, apply) => edit(autofillText(path), apply);
  edit = plainEdit;
  replaceOnce = plainReplace;
  edit(
    "components/android_autofill/browser/java/src/org/chromium/components/autofill/FormData.java",
    (source) =>
      replaceOnce(
        source,
        "    public final int mSessionId;\n    public final String mName;\n    public final String mHost;\n    public final List<FormFieldData> mFields;\n\n    @VisibleForTesting\n",
        "    public final int mSessionId;\n    public final String mName;\n    public final String mHost;\n    public final String mMainFrameOrigin;\n    public final List<FormFieldData> mFields;\n\n    @VisibleForTesting\n",
        "Autofill full origin 1",
      ),
  );
  edit(
    "components/android_autofill/browser/java/src/org/chromium/components/autofill/FormData.java",
    (source) =>
      replaceOnce(
        source,
        '            int sessionId,\n            @JniType("std::u16string") String name,\n            @JniType("std::string") String origin,\n            @JniType("std::vector") List<FormFieldData> fields) {\n        return new FormData(sessionId, name, origin, fields);\n    }\n\n    public FormData(int sessionId, String name, String host, List<FormFieldData> fields) {\n        mSessionId = sessionId;\n        mName = name;\n        mHost = host;\n        mFields = fields;\n    }\n\n',
        '            int sessionId,\n            @JniType("std::u16string") String name,\n            @JniType("std::string") String origin,\n            @JniType("std::string") String mainFrameOrigin,\n            @JniType("std::vector") List<FormFieldData> fields) {\n        return new FormData(sessionId, name, origin, fields, mainFrameOrigin);\n    }\n\n    public FormData(int sessionId, String name, String host, List<FormFieldData> fields) {\n        this(sessionId, name, host, fields, "");\n    }\n\n    public FormData(int sessionId, String name, String host, List<FormFieldData> fields,\n            String mainFrameOrigin) {\n        mSessionId = sessionId;\n        mName = name;\n        mHost = host;\n        mMainFrameOrigin = mainFrameOrigin;\n        mFields = fields;\n    }\n\n',
        "Autofill full origin 2",
      ),
  );
  edit(
    "components/android_autofill/browser/java/src/org/chromium/components/autofill/FormData.java",
    (source) =>
      replaceOnce(
        source,
        '     */\n    public void fillViewStructure(ViewStructure structure, short focusFieldIndex) {\n        structure.setWebDomain(mHost);\n        structure.setHtmlInfo(\n                structure.newHtmlInfoBuilder("form").addAttribute("name", mName).build());\n        int index = structure.addChildCount(mFields.size());\n',
        '     */\n    public void fillViewStructure(ViewStructure structure, short focusFieldIndex) {\n        structure.setWebDomain(mHost);\n        // Browser-process origins survive Android\'s scheme/host-only setWebDomain.\n        // Never derive these values from DOM attributes or the form action URL.\n        structure.getExtras().putInt("ai.eliza.autofill.version", 1);\n        structure.getExtras().putString("ai.eliza.autofill.origin", mHost);\n        structure.getExtras().putString("ai.eliza.autofill.topOrigin", mMainFrameOrigin);\n        structure.setHtmlInfo(\n                structure.newHtmlInfoBuilder("form").addAttribute("name", mName).build());\n        int index = structure.addChildCount(mFields.size());\n',
        "Autofill full origin 3",
      ),
  );
  edit(
    "components/android_autofill/browser/java/src/org/chromium/components/autofill/FormData.java",
    (source) =>
      replaceOnce(
        source,
        "            }\n            child.setHint(field.mPlaceholder);\n            child.setWebDomain(field.mOrigin);\n\n            RectF bounds = field.getBoundsInContainerViewCoordinates();\n            // Field has no scroll.\n",
        '            }\n            child.setHint(field.mPlaceholder);\n            child.setWebDomain(field.mOrigin);\n            child.getExtras().putString("ai.eliza.autofill.fieldOrigin", field.mOrigin);\n\n            RectF bounds = field.getBoundsInContainerViewCoordinates();\n            // Field has no scroll.\n',
        "Autofill full origin 4",
      ),
  );
  edit(
    "components/android_autofill/browser/form_data_android_bridge_impl.cc",
    (source) =>
      replaceOnce(
        source,
        "  ScopedJavaLocalRef<jobject> obj = Java_FormData_createFormData(\n      env, session_id.value(), form.name(),\n      /*origin=*/\n      form.url().DeprecatedGetOriginAsURL().spec(), android_objects);\n  java_ref_ = JavaObjectWeakGlobalRef(env, obj);\n  return obj;\n}\n",
        "  ScopedJavaLocalRef<jobject> obj = Java_FormData_createFormData(\n      env, session_id.value(), form.name(),\n      /*origin=*/\n      form.url().DeprecatedGetOriginAsURL().spec(),\n      form.main_frame_origin().Serialize(), android_objects);\n  java_ref_ = JavaObjectWeakGlobalRef(env, obj);\n  return obj;\n}\n",
        "Autofill full origin 5",
      ),
  );
}
