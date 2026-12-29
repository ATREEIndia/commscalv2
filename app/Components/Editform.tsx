import React, { useEffect, useMemo, useState } from 'react'
import { categorylist, buildTagSuggestions, delete_sheet_row_url, itemprobes, mentionlist, platformlist, sheetupdateurl, taskprobs, useUsers } from '../constants'
import { auth, db, firestore } from '../firebase/firebase';
import { ref, onValue, push, get, set, query, orderByChild, equalTo, update } from "firebase/database";
import { add, format } from 'date-fns';
import { onAuthStateChanged } from 'firebase/auth';
import { addDoc, collection, deleteDoc, doc, getDoc, getDocs, limit, query as fsQuery, serverTimestamp, setDoc, Timestamp, updateDoc, where } from 'firebase/firestore';
import dayjs, { IST } from '../../lib/dayjs';
import { notify } from '../../lib/notifications';
import { useRouter } from 'next/navigation';
import { submitToSheet } from '../Posttosheet';
import { UserMyAppContext } from '../Context/MyAppContext';
import TagInput from './TagInput';
import ImageCropModal from './ImageCropModal';
import FormattedTextarea from './FormattedTextarea';
import { renderFormatted, stripFormatting } from '../../lib/richText';
import { READ_MORE_MAX_CHARS } from '../../lib/aiPrompts';
import { History, Sparkles } from 'lucide-react';
import { trackItems } from '../../lib/itemHistory';
import ItemHistoryPopup from './ItemHistoryPopup';

type Props = {

    user?: string,
    userEmail?: string,
    showSkipWTW?: boolean,

    changeformvisibility: () => void | null,
    selectedEntry?: itemprobes | null
    showToast?: (message: string) => void
    items?: itemprobes[]
}

function formatTimestamp(ms: number): string {
    return new Date(ms).toLocaleString('en-IN', {
        day: '2-digit', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit',
        timeZone: 'Asia/Kolkata',
    });
}

const Editform = ({ changeformvisibility, selectedEntry, showToast, user, showSkipWTW = false, userEmail = "", items = [] }: Props) => {
    const { users, loading } = useUsers();
    const userlist = users.map(user => user.email);

    const [updateBtnText, setupdateBTNText] = useState('Update')

    const { isRegUser, role, isGuest } = UserMyAppContext()
    const router = useRouter()

    // ── AI edit of the description (registered users only, not guests) ──────────
    const canAiEdit = isRegUser && !isGuest
    // the item's change history (registered users only, not guests)
    const canSeeHistory = isRegUser && !isGuest
    const [showHistory, setShowHistory] = useState(false)
    const [aiBusy, setAiBusy] = useState(false)
    // Both versions are kept so the user can switch between them freely.
    // maxChars: the target length the AI version was made for.
    const [aiPair, setAiPair] = useState<{ original: string; edited: string; maxChars?: number } | null>(null)
    const [aiError, setAiError] = useState('')
    // "Edit with AI" first asks for the target maximum length (string while typing).
    const [aiAskMax, setAiAskMax] = useState<string | null>(null)
    // Closing the form (Cancel, backdrop, after save/delete) also hides the target-length row.
    const closeForm = () => { setAiAskMax(null); changeformvisibility() }
    // Which saved version the box shows now (null once the user types something else).
    const getAiView = (): 'original' | 'edited' | null =>
        !aiPair ? null : description === aiPair.edited ? 'edited' : description === aiPair.original ? 'original' : null
    // Visible characters (bold/italic markers aren't counted).
    const charCount = (text: string) => stripFormatting(text).length
    const hasReadMore = () => typeof url === 'string' && url.trim().startsWith('http')

    const openAiAsk = () => {
        if (aiBusy || !description.trim()) return
        setAiError('')
        // Suggest the last target, else the newsletter's Read More cut, else the current length.
        const suggested = getAiView() && aiPair?.maxChars
            ? aiPair.maxChars
            : hasReadMore() ? READ_MORE_MAX_CHARS : charCount(description)
        // A new edit always starts from the user's own text, never the AI's: show the
        // original in the box now, so it's clear what will be edited.
        if (aiPair && getAiView() === 'edited') setDescription(aiPair.original)
        setAiAskMax(String(suggested))
    }

    const aiEditDescription = async (maxChars: number) => {
        setAiAskMax(null)
        if (aiBusy || !description.trim()) return
        setAiError('')
        // While a saved version is shown, edit the original again (so a new target
        // length starts from the user's own text, not the AI's).
        const before = aiPair && getAiView() ? aiPair.original : description
        // Same text and same target as last time: show the saved AI version, no API call.
        if (aiPair && before === aiPair.original && aiPair.maxChars === maxChars) { setDescription(aiPair.edited); return }
        setAiBusy(true)
        try {
            const idToken = await auth.currentUser?.getIdToken()
            const res = await fetch('/api/ai-edit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) },
                body: JSON.stringify({ text: before, url, maxChars }),
            })
            const data = await res.json().catch(() => ({} as Record<string, unknown>))
            if (!res.ok || typeof data.text !== 'string') throw new Error((data.error as string) || 'AI edit failed.')
            if (data.text === before) { setDescription(before); setAiError('No changes suggested.'); return }
            setAiPair({ original: before, edited: data.text, maxChars })
            setDescription(data.text)
        } catch (err) {
            setAiError(err instanceof Error ? err.message : 'AI edit failed.')
        } finally {
            setAiBusy(false)
        }
    }

    const [username, setUsername] = useState<string | null>("null");
    useEffect(() => {
        clearform();
        const unsubscribe = onAuthStateChanged(auth, (user) => {
            setUsername(user?.displayName ?? "Login");
        });
        return () => unsubscribe();
    }, []);

    const [entryid, Setentryid] = useState('')

    const [mentions, setMentions] = useState<string[]>([]);

    const [assign_to, setAssignTo] = useState<string[]>([]);
    const [mentionstring, setMentionstring] = useState<string>("");
    const [assigned_toString, setassigned_toString] = useState<string>("");

    const [date, setDate] = useState<string>("");
    const [Smdeadline, setSmDeadline] = useState<string>("");
    const [title, setTitle] = useState<string>("");
    const [smDoc, setSmDoc] = useState<string>("");

    const [url, setUrl] = useState<string>("");
    const [imgUrl, setImgUrl] = useState<string>("");
    // Newsletter banner image, shown in the form only when the item is marked as a banner on /genwtw
    const [bannerUrl, setBannerUrl] = useState<string>("");
    const [description, setDescription] = useState<string>("");
    const [category, setCategory] = useState<string>("");
    const [platform, setPlatform] = useState<string>("");
    const [remarks, setRemarks] = useState<string>("");

    const [sm_status, SetSMStatus] = useState("")
    const [wtw_status, SetWTWStatus] = useState(false)


    const [cnfkey, setcnfkey] = useState<string>("");

    const [iscnfwindowopen, setIscnfwindowopen] = useState(false);

    const [title_error, setTitle_error] = useState<boolean>(false);
    const [date_error, setDate_error] = useState<boolean>(false);
    const [categorry_error, setCategory_error] = useState<boolean>(false);
    const [deadline_error, setDeadline_error] = useState<boolean>(false);
    const [dec_error, setDec_error] = useState<boolean>(false);
    const [imgUrl_error, setImgurl_error] = useState<boolean>(false);
    const [mention_error, setmention_error] = useState<boolean>(false);
    const [isshowcopy, setIsshowcopy] = useState<boolean>(false);

    const [mandatory_platform, setMandatory_platform] = useState<boolean>(false);
    const [platform_error, setPlatform_error] = useState<boolean>(false);

    const [click, setClick] = useState<boolean>(false);

    const [copyStatus, setCopyStatus] = useState('');

    const smPostUrl = selectedEntry?.smPostId
        ? `${process.env.NEXT_PUBLIC_APP_URL || (typeof window !== 'undefined' ? window.location.origin : '')}/smcal/${selectedEntry.smPostId}`
        : null;

    const [tags, setTags] = useState<string[]>(selectedEntry?.tags ?? []);

    // Uploads are limited to the person who added the entry and admins.
    const canUpload = (!!userEmail && selectedEntry?.addedBy === userEmail) || (isRegUser && role === "admin") || (isRegUser && role === "Editor");
    type UploadKind = 'file' | 'image' | 'banner'
    const [uploading, setUploading] = useState<'' | UploadKind>('');
    const [uploadError, setUploadError] = useState<'' | UploadKind>('');
    const [cropFile, setCropFile] = useState<File | null>(null);

    const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>, kind: UploadKind) => {
        const selectedFile = e.target.files?.[0];
        e.target.value = '';
        if (!selectedFile || uploading) return;
        if (kind !== 'file' && !selectedFile.type.startsWith("image/")) {
            alert("Please select an image file");
            return;
        }
        if (kind === 'image') {
            // Offer a 16:9 crop first; the upload runs from the crop dialog.
            setCropFile(selectedFile);
            return;
        }
        // Banners are never cropped, so they upload as they are.
        await uploadSelected(selectedFile, kind);
    }

    const uploadSelected = async (selectedFile: File, kind: UploadKind) => {
        setCropFile(null);
        setUploading(kind);
        setUploadError('');
        try {
            const formData = new FormData();
            formData.append('file', selectedFile);
            formData.append("fileName", selectedFile.name);
            const response = await fetch('/api/upload', { method: 'POST', body: formData });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || "upload failed on server");

            if (kind === 'file') setUrl(data.filelink + "");
            else if (kind === 'banner') setBannerUrl(data.filelink + "");
            else setImgUrl(data.filelink + "");
        } catch (error) {
            console.log("upload error: " + error);
            setUploadError(kind);
        } finally {
            setUploading('');
        }
    }

    const uploadButton = (kind: UploadKind, current: string) => {
        const id = kind === 'file' ? 'editFileUpload' : kind === 'banner' ? 'editBannerUpload' : 'editImageUpload';
        const noun = kind === 'file' ? 'file' : kind === 'banner' ? 'banner' : 'image';
        const label = uploading === kind
            ? `Uploading ${noun}…`
            : `${current.includes("http") ? "Replace" : "Upload"} ${noun}`;
        return (
            <div className='flex flex-col gap-1 p-2'>
                <div className='flex items-center'>
                    <label
                        htmlFor={id}
                        className={`text-sm text-white px-4 py-2 rounded-lg shadow-md transition ${uploading ? "bg-blue-300 cursor-not-allowed" : "bg-blue-500 hover:bg-blue-700 cursor-pointer"}`}
                    >
                        {label}
                    </label>
                    <input
                        id={id}
                        type="file"
                        accept={kind === 'file' ? "*/*" : "image/*"}
                        disabled={!!uploading}
                        onChange={(e) => handleUpload(e, kind)}
                        className="hidden"
                    />
                </div>
                {uploadError === kind
                    ? <span className='text-xs text-red-800'>Upload failed. Upload to the <a className='text-blue-700 underline' href='https://drive.google.com/drive/folders/1YgMS9-em71U_UfSdfydsihLgOggTrUDI' target='_blank'>folder</a> directly and paste the url</span>
                    : <span className='text-xs text-blue-800'>Max upload size is {kind === 'file' ? 4 : 3} MB. </span>}
            </div>
        );
    }

    const tagSuggestions = useMemo(() => buildTagSuggestions(items), [items]);



    useEffect(() => {

        setMentionstring(mentions.join(", "));
        setassigned_toString(assign_to.join(", "));

        //console.log(date);

    }, [mentions, assign_to, date, title, smDoc, url, imgUrl, description, category, platform, remarks]);

    const add_to_db = ({ date, createdon, title, assigned_to, deadline, description, category, platform, url, img_url, mention, remarks, sm_status, tags }: itemprobes) => {
        const dataRef = ref(db, '/items/' + selectedEntry?.id);
        const newdataRef = push(dataRef);

        const currentUserEmail = auth.currentUser?.email ?? "";
        const isDifferentUser = !!selectedEntry?.addedBy && currentUserEmail !== selectedEntry.addedBy;



        console.log("sm== " + sm_status)
        const updatePayload: Record<string, any> = {
            date: date,
            createdon: createdon,
            title: title,
            smdoc: smDoc,
            assigned_to: assigned_to,
            deadline: deadline,
            description: description,
            category: category,
            platform: platform,
            url: url,
            img_url: img_url,
            mention: mention,
            remarks: remarks,
            sm_status: sm_status,
            tags: tags,
        };

        // Keep both AI-edit versions while the saved description is one of them; once it's
        // been retyped into something else, the stored pair is dropped (null removes it).
        const keepAiPair = !!aiPair && (description === aiPair.original || description === aiPair.edited);
        updatePayload.descriptionOriginal = keepAiPair ? aiPair!.original : null;
        updatePayload.descriptionAi = keepAiPair ? aiPair!.edited : null;
        updatePayload.descriptionAiMax = keepAiPair && aiPair!.maxChars ? aiPair!.maxChars : null;

        // Only banner items carry a banner image; other items are left untouched.
        if (selectedEntry?.wtwBanner) {
            updatePayload.wtwBanner = true;
            updatePayload.wtwBannerUrl = bannerUrl.trim();
        }

        // Self-edits by the original creator aren't tracked as updates.
        // Legacy entries with no addedBy are always attributed to the editor.
        if (isDifferentUser || !selectedEntry?.addedBy) {
            updatePayload.updatedBy = currentUserEmail;
            updatePayload.updatedAt = Date.now();
        }

        const assignees = [...assign_to]

        return trackItems([selectedEntry?.id], 'Edited', () => update(dataRef, updatePayload))
            .then(async () => {
                //console.log('Data added successfully!');
                await addToTask({ title, description, url, assigned_to: assignees, current_status: sm_status, createdon: new Date().toISOString().split('T')[0] })
                // clearform();
                if (mayOfferSmCal) offerSmCalPost()

            })
            .catch((error) => {
                console.error('Error adding data:', error);
            });
    }

    // Leaves the item out of the WTW newsletter (registered users only).
    const skipWtw = async () => {
        if (!isRegUser || !selectedEntry?.id) return
        try {
            await trackItems([selectedEntry.id], 'Skipped from WTW', () => update(ref(db, '/items/' + selectedEntry.id), { wtw_status: false }))
            SetWTWStatus(false)
            showToast ? showToast("Item skipped from WTW") : ""
            closeForm()
        } catch (error) {
            console.error('Skipping WTW failed:', error)
            alert('Could not skip the item. Please try again.')
        }
    }

    const processDBpush = () => {

        if (updateBtnText === 'Updating...') return


        if (!date) {
            setDate_error(true);
        } else { setDate_error(false); }

        if (!title) {
            setTitle_error(true);
        } else { setTitle_error(false); }

        if (!category) {
            setCategory_error(true);
        } else { setCategory_error(false); }

        if (!Smdeadline && assign_to.length > 0) {
            setDeadline_error(true);
        } else { setDeadline_error(false); }

        if (Smdeadline < date && assign_to.length > 0) {
            alert("Deadline is not valid");
            return;
        }
        if (description.length < 1) {
            setDec_error(true);
        }
        else {
            setDec_error(false);
        }
        if (imgUrl.length < 2) {
            setImgurl_error(true);
        }
        else {
            setImgurl_error(false);
        }
        if (mentions.length < 1) {
            setmention_error(true)
        } else {
            setmention_error(false)
        }

        if (mandatory_platform && platform == "") {
            setPlatform_error(true)
        } else {
            setPlatform_error(false)
        }




        if (date == "" || title == "" || category == "" || (assign_to.length > 0 && Smdeadline == "") || url == "" || description == "" || imgUrl.length < 2 || mentions.length < 1 || (mandatory_platform && platform == "")) {
            alert("Please fill all the required fields");
            return;
        }

        if (!categorylist.includes(category)) {
            alert('Please pick a valid category from the dropdown (legacy values are no longer supported)');
            return;
        }
        // if (tags.length < 2) {
        //     alert('Please add at least 2 tags');
        //     return;
        // }
        if (tags.length > 5) {
            alert('Maximum 5 tags allowed');
            return;
        }

        setupdateBTNText('Updating...')

        callsheetque(
            "replace"

        );




        let customsm_status = sm_status;

        // Assigning someone (new assignee, or none set yet) moves the post to Working,
        // unless it has already been posted.
        // "No Post" (set when the SM Cal post is deleted) never stays once someone is assigned again.
        if (assigned_toString.length > 0 && sm_status !== 'Posted' && (sm_status.length < 1 || sm_status === 'No Post' || newlyAssigned)) {
            customsm_status = 'Working'
        }

        // "Working" only means someone is on it; other statuses (No Post, Posted, …) are kept.
        if (sm_status === 'Working' && assigned_toString.length < 1) {
            customsm_status = ''
        }




        add_to_db({
            date: date,
            createdon: new Date().toISOString().split('T')[0],
            title: title,
            smdoc: smDoc,
            assigned_to: assigned_toString,
            deadline: Smdeadline,
            description: description,
            category: category,
            platform: platform,
            url: url,
            img_url: imgUrl,
            sm_status: customsm_status,
            mention: mentionstring,
            website_status: false,
            remarks: remarks,
            tags: tags,
        }).finally(() => setupdateBTNText('Update'));
        update_Sheet(date, title, customsm_status);

        // When SM Cal may be offered, the form stays open until offerSmCalPost decides.
        if (!mayOfferSmCal) closeForm();
        setClick(!click);

    }



    // People added in this edit (assigned_to is stored as "a@x, b@y").
    const previouslyAssigned = (selectedEntry?.assigned_to || '').split(',').map((e) => e.trim()).filter(Boolean)
    const newlyAssigned = assign_to.some((e) => !previouslyAssigned.includes(e))
    const mayOfferSmCal = isRegUser && newlyAssigned && sm_status !== 'Posted' && !!selectedEntry?.id && !selectedEntry?.smPostId

    const [smCalPrompt, setSmCalPrompt] = useState(false)

    // After someone is assigned, offer to create the SM Cal post now if the item has none yet;
    // otherwise close the form as a normal save would.
    const offerSmCalPost = async () => {
        const id = selectedEntry?.id
        try {
            if (!id) throw new Error('No item id')
            const task = await getDoc(doc(firestore, 'tasks', id))
            const posts = await getDocs(fsQuery(collection(firestore, 'posts'), where('sourceTaskId', 'in', Array.from(new Set([id, selectedEntry?.title || id]))), limit(1)))
            if (!task.data()?.linkedSmPostId && posts.empty) {
                setSmCalPrompt(true)
                return
            }
        } catch (error) {
            console.error('Checking for an SM Cal post failed:', error)
        }
        closeForm()
    }

    const answerSmCalPrompt = (addNow: boolean) => {
        setSmCalPrompt(false)
        closeForm()
        if (addNow && selectedEntry?.id) router.push(`/smcal?newPostFor=${encodeURIComponent(selectedEntry.id)}`)
    }

    const addToTask = async ({ title, description, url, assigned_to, current_status }: taskprobs) => {




        try {
            const uid = selectedEntry?.id || ""
            const taskref = doc(firestore, "tasks", uid);


            await setDoc(taskref, {

                date: date,
                createdon: new Date().toISOString().split('T')[0],
                title: title,
                smdoc: smDoc,
                assigned_to: assigned_to,
                deadline: Smdeadline,
                description: description,
                category: category,
                platform: platform,
                url: url,
                img_url: imgUrl,
                mention: mentionstring,
                website_status: false,
                remarks: remarks,
                id: selectedEntry?.id,

                // completed_by is left out so editing the entry doesn't wipe who has finished the task
                // The status actually saved on the item (e.g. "Working" after a new assignment)
                current_status: current_status ?? sm_status,

                // The item already has a post: link this task to it so SM Cal doesn't offer to create another
                ...(selectedEntry?.smPostId ? { linkedSmPostId: selectedEntry.smPostId } : {}),

                // merge keeps fields set elsewhere (e.g. linkedSmPostId from SM Cal)
            }, { merge: true }).then(() => {
                //console.log('Task added successfully!');
                syncPostAssignee(assigned_to);
                syncPostDeadline(Smdeadline);
            }
            )

        } catch (error) { }
    }

    // The task deadline is the linked SM Cal post's date: move the post to the new day, keeping its time (IST).
    const syncPostDeadline = async (deadline: string) => {
        if (!deadline || !selectedEntry?.id) return;
        try {
            let postId = selectedEntry.smPostId;
            if (!postId) {
                const ids = Array.from(new Set([selectedEntry.id, selectedEntry.title || selectedEntry.id]));
                const found = await getDocs(fsQuery(collection(firestore, 'posts'), where('sourceTaskId', 'in', ids), limit(1)));
                postId = found.docs[0]?.id;
            }
            if (!postId) return;
            const postRef = doc(firestore, 'posts', postId);
            const postSnap = await getDoc(postRef);
            if (!postSnap.exists()) return;

            const post = postSnap.data();
            const current = post.scheduledAt?.toDate ? dayjs(post.scheduledAt.toDate()).tz(IST) : null;
            if (current && current.format('YYYY-MM-DD') === deadline) return;

            const time = current ? current.format('HH:mm') : '10:00';
            const next = dayjs.tz(`${deadline}T${time}`, IST);
            await updateDoc(postRef, { scheduledAt: Timestamp.fromDate(next.toDate()) });

            const actor = auth.currentUser;
            await addDoc(collection(firestore, 'posts', postId, 'history'), {
                type: 'schedule_changed',
                actor: {
                    uid: actor?.uid || '',
                    name: actor?.displayName || 'User',
                    photoURL: actor?.photoURL || '',
                    email: actor?.email || '',
                },
                timestamp: serverTimestamp(),
                before: current ? current.format('DD MMM YYYY, hh:mm A') : '',
                after: next.format('DD MMM YYYY, hh:mm A'),
            });

            // Same in-app notification + email as rescheduling from the post page.
            const before = current ? current.format('DD MMM YYYY, hh:mm A') : 'unscheduled';
            const name = actor?.displayName || 'User';
            await notify({
                recipients: [post.createdBy?.email, post.assignedTo],
                actor: { email: actor?.email || '', name, photoURL: actor?.photoURL || '' },
                type: 'post_edited',
                postId,
                postTitle: post.title,
                message: `${name} rescheduled "${post.title}"\n${before} ➜ ${next.format('DD MMM YYYY, hh:mm A')}`,
            });
        } catch (error) {
            console.error('Error syncing post deadline:', error);
        }
    }

    // A post has a single assignee, so the first person on the task owns the linked SM Cal post.
    const syncPostAssignee = async (assigned_to: string[]) => {
        const postId = selectedEntry?.smPostId;
        if (!postId) return;
        try {
            const postRef = doc(firestore, 'posts', postId);
            const postSnap = await getDoc(postRef);
            if (!postSnap.exists()) return;

            const post = postSnap.data();
            const newEmail = assigned_to[0] || '';
            if (!newEmail || newEmail === post.assignedTo) return;

            const newName = users.find((u) => u.email === newEmail)?.displayName || newEmail;
            await updateDoc(postRef, { assignedTo: newEmail, assignedToName: newName });

            const current = auth.currentUser;
            await addDoc(collection(firestore, 'posts', postId, 'history'), {
                type: 'assignment_changed',
                actor: {
                    uid: current?.uid || '',
                    name: current?.displayName || 'User',
                    photoURL: current?.photoURL || '',
                    email: current?.email || '',
                },
                timestamp: serverTimestamp(),
                before: JSON.stringify({ email: post.assignedTo || '', name: post.assignedToName || '' }),
                after: JSON.stringify({ email: newEmail, name: newName }),
            });
        } catch (error) {
            console.error('Error syncing post assignee:', error);
        }
    }

    const update_Sheet = (date: string, title: string, current_status: string) => {
        const base = sheetupdateurl

        const formattedDate = format(date, 'MMM yy'); //date as month year
        const formated_date = date.split("-").reverse().join("/"); //data date
        const params = {
            date: formated_date,
            title: title,
            smdoc: smDoc,
            desc: description,
            cat: category,
            platform: platform,
            url: url,
            img_url: imgUrl,
            mention: mentionstring,
            remarks: remarks,
            smstatus: sm_status,
            assignto: assign_to.join(", "),
            wtw: wtw_status
        }
        const query = Object.entries(params)
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? '')}`)
            .join('&');

        const fullUrl = `${base}?${query}`;

        console.log("Full URL:", fullUrl);


        fetch(fullUrl).
            then(res => res.text())
            .then(response => {

                showToast ? showToast("Sheet updated successfully") : ""
                //alert("Resp:" + response);
            })
            .catch(error => {
                // alert("Error:" + error);
            });
        //     const res = await fetch(sheetupdateurl, {
        //         method: "POST",
        //         headers: {
        //             "Content-Type": "application/json",
        //         },
        //         body: JSON.stringify(params),
        //     });

        //     if (!res.ok) throw new Error(`HTTP error! Status: ${res.status}`);
        //     const text = await res.text();
        //     alert("Resp: " + text);
        // } 
        setClick(!click);
    }

    const clearform = () => {
        setAiAskMax(null);
        setDate("");
        setTitle("");
        setSmDoc("");
        setUrl("");
        setImgUrl("");
        setDescription("");
        setCategory("");
        setPlatform("");
        setRemarks("");
        setMentions([]);
        setAssignTo([]);
        setTags([]);
        setDec_error(false)
        setImgurl_error(false)
        setmention_error(false)
        setPlatform_error(false)


    }

    const verifykey = () => {
        //dummy verification
        if (cnfkey === "delete") {
            deleteentry();
            setcnfkey("");
            setIscnfwindowopen(false);
        }
        else {
            alert("Invalid key");
        }



    }
    const deleteentry = async () => {
        if (!selectedEntry?.id) {
            alert("No entry selected");
            return;
        }

        const dataRef = ref(db, '/items/' + selectedEntry.id);

        try {
            // Delete from Realtime Database first
            await trackItems([selectedEntry.id], 'Deleted', () => set(dataRef, null));

            // Delete linked task from Firestore (by title — primary link)
            try {
                const taskByTitleRef = doc(firestore, 'tasks', selectedEntry.title);
                const titleSnap = await getDoc(taskByTitleRef);
                if (titleSnap.exists()) {
                    await deleteDoc(taskByTitleRef);
                }
            } catch (err) {
                console.error('Failed to delete task by title:', err);
            }

            // Also try by id (secondary link, matches updatetask pattern)
            try {
                const taskByIdRef = doc(firestore, 'tasks', selectedEntry.id);
                const idSnap = await getDoc(taskByIdRef);
                if (idSnap.exists()) {
                    await deleteDoc(taskByIdRef);
                }
            } catch (err) {
                console.error('Failed to delete task by id:', err);
            }

            // Existing cleanup
            delete_from_sheet(selectedEntry.title);
            clearform();
            closeForm();
            //log entry can be added here
        } catch (error) {
            console.error('Error deleting data:', error);
            alert('Failed to delete entry. Please try again.');
        }
    }

    const deleteentry0 = () => {


        if (!selectedEntry?.id) {
            alert("No entry selected");
            return;
        }
        const dataRef = ref(db, '/items/' + selectedEntry.id);
        trackItems([selectedEntry.id], 'Deleted', () => set(dataRef, null))
            .then(() => {
                // alert('Data deleted successfully!');
                delete_from_sheet(selectedEntry.title);
                clearform();
                closeForm();
                //log entry can be added here
            })
            .catch((error) => {
                console.error('Error deleting data:', error);
            });
    }

    const delete_from_sheet = (title: string) => {
        const base = delete_sheet_row_url;
        const formattedDate = format(date, 'MMM yy');
        const params = {
            search: title,
            sheetname: formattedDate,
            user: username
        };
        const query = Object.entries(params)
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v ?? '')}`)
            .join('&');
        const fullUrl = `${base}?${query}`;
        fetch(fullUrl)
            .then(res => res.text())
            .then(response => {
                // alert("Resp:" + response);
            })
            .catch(error => {
                // alert("Error:" + error);
            });
    }


    useEffect(() => {
        if (selectedEntry) {
            setDec_error(false)
            setImgurl_error(false)
            setmention_error(false)
            setPlatform_error(false)
            setUploadError('')

            //console.log("Selected entry data=");

            setDate(selectedEntry.date ? selectedEntry.date : "");
            setTitle(selectedEntry.title ? selectedEntry.title : "");
            setSmDoc(selectedEntry.smdoc ? selectedEntry.smdoc : "");
            setUrl(selectedEntry.url ? selectedEntry.url : "");
            setImgUrl(selectedEntry.img_url ? selectedEntry.img_url : "");
            setBannerUrl(selectedEntry.wtwBannerUrl ? selectedEntry.wtwBannerUrl : "");
            setDescription(selectedEntry.description ? selectedEntry.description : "");
            // Restore saved AI-edit versions so the user can keep switching between them.
            setAiPair(selectedEntry.descriptionOriginal != null && selectedEntry.descriptionAi != null
                ? { original: selectedEntry.descriptionOriginal, edited: selectedEntry.descriptionAi, maxChars: selectedEntry.descriptionAiMax ?? undefined }
                : null);
            setAiError('');
            setAiAskMax(null);
            setCategory(selectedEntry.category ? selectedEntry.category : "");
            setPlatform(selectedEntry.platform ? selectedEntry.platform : "");
            setRemarks(selectedEntry.remarks ? selectedEntry.remarks : "");
            SetSMStatus(selectedEntry?.sm_status ? selectedEntry.sm_status : "");
            SetWTWStatus(selectedEntry?.wtw_status ? selectedEntry.wtw_status : false);

            setSmDeadline(selectedEntry.deadline ? selectedEntry.deadline : "");
            setTags(selectedEntry.tags ?? []);

            if (selectedEntry.mention) {
                const mentionArray = selectedEntry.mention.split(",").map(item => item.trim());
                setMentions(mentionArray);
            } else {
                setMentions([]);
            }
            if (selectedEntry.assigned_to) {

                const assignToArray = selectedEntry.assigned_to.split(",").map(item => item.trim());
                setAssignTo(assignToArray);



            } else {
                setAssignTo([]);

            }


        }
    }, [selectedEntry, click]);

    const copy_mentions_clipboard = (mentionstring: string) => {
        navigator.clipboard.writeText(mentionstring).then(() => {
            //alert("Mentions copied to clipboard");
            setIsshowcopy(true);
            setTimeout(() => {
                setIsshowcopy(false);
            }, 2000);
        }).catch((err) => {
            alert("Failed to copy mentions: " + err);
        });
    }


    const callsheetque = (action: string) => {
        console.log('caling sheet que')
        const formated_date = date.split("-").reverse().join("/");
        submitToSheet({

            timestamp: new Date().toString().split('GMT')[0],
            action: action,
            date: formated_date,
            category: category,
            title: title,
            platform: platform,
            url: url,
            description: description,
            mention: mentionstring,
            img_url: imgUrl,
            wtw: wtw_status.toString(),
            website: '',
            remarks: remarks,
            sm_status: sm_status,
            assigned_to: assign_to.join(", "),
            req_by: user || '',
        });

    }

    const formatDate = (date: Date) => {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, "0");
        const day = String(date.getDate()).padStart(2, "0");
        return `${year}-${month}-${day}`;
    };

    const today = new Date();

    const minDate = formatDate(
        new Date(today.getFullYear(), today.getMonth(), 1)
    );

    // const maxDate = formatDate(
    //     new Date(today.getFullYear(), today.getMonth() + 1, 0)
    // );
    const maxDate = formatDate(new Date());

    const handleDateClick = (e: React.MouseEvent<HTMLInputElement>) => {
        const input = e.currentTarget;

        if (typeof input.showPicker === "function") {
            try {
                input.showPicker();
            } catch (error) {
                console.error("Unable to open date picker:", error);
            }
        }
    };


    useEffect(() => {
        const catlist = [
            "Authored Journal Articles",
            "Authored Popular Article",
            "Video",
            "Featured Popular Article",
            "Podcast",
            "Book",
            "Book chapters",
            "Policy Brief",
            "Report",
        ];

        setMandatory_platform(catlist.includes(category));
    }, [category]);



    return (
        <div className='w-full h-screen relative flex justify-center  ' >
            <div className='absolute top-0 left-0 bg-black opacity-15 w-full h-full' onClick={closeForm}></div>

            <div className='absolute w-[90%] max-h-[80%] p-4 flex flex-col z-30 bg-white rounded-lg shadow-lg m-4 overflow-y-scroll ' >
                <div className='w-full flex items-center justify-between gap-2'>
                    <h1 className='text-xl font-semibold text-gray-700'>Edit Item </h1>
                    {/* who changed what, and when (registered users only) */}
                    {canSeeHistory && selectedEntry?.id && (
                        <button
                            type='button'
                            onClick={() => setShowHistory(true)}
                            title='History: who edited this item and when'
                            aria-label='Item history'
                            className='flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-gray-600 hover:bg-gray-100 hover:text-gray-900 cursor-pointer'
                        >
                            <History size={16} /> History
                        </button>
                    )}
                </div>

                {(selectedEntry?.addedBy || selectedEntry?.updatedBy) && (
                    <div className="w-full text-xs text-gray-500 border-b border-gray-100 pb-2 mb-3 flex flex-col gap-1">
                        {selectedEntry?.addedBy && (
                            <div>
                                <span className="font-medium">Added by:</span> {selectedEntry.addedBy.split('@')[0]}
                                {selectedEntry?.addedAt && (
                                    <span className="ml-1 text-gray-400">
                                        on {formatTimestamp(selectedEntry.addedAt)}
                                    </span>
                                )}
                            </div>
                        )}
                        {selectedEntry?.updatedBy && (
                            <div>
                                <span className="font-medium">Last updated by:</span> {selectedEntry.updatedBy.split('@')[0]}
                                {selectedEntry?.updatedAt && (
                                    <span className="ml-1 text-gray-400">
                                        on {formatTimestamp(selectedEntry.updatedAt)}
                                    </span>
                                )}
                            </div>
                        )}
                    </div>
                )}



                <div className='w-full flex flex-col py-1 mt-4'>
                    <label className='text-sm font-medium text-gray-600 px-2'>Date of Publication / Event</label>
                    <input disabled={!isRegUser && selectedEntry?.addedBy != userEmail} className={`  p-2 border-2  ${date_error ? "border-red-200" : "border-gray-100"} rounded-xl shadow text-sm`} type='date'

                        max={maxDate}
                        onClick={handleDateClick}
                        onKeyDown={(e) => {
                            if (
                                e.key !== "Tab" &&
                                e.key !== "Escape"
                            ) {
                                e.preventDefault();
                            }
                        }}

                        onChange={(e) => { setDate(e.target.value) }} value={date}></input>
                </div>

                <div className='w-full flex flex-col py-1 mt-4'>
                    <label className='text-sm font-medium text-gray-600 px-2'>Title</label>
                    <FormattedTextarea singleLine allowBold={false} disabled={!isRegUser && selectedEntry?.addedBy != userEmail} className={`w-full p-2 border-2  ${title_error ? "border-red-200" : "border-gray-100"} rounded-xl shadow text-sm`} onChange={setTitle} value={title} />
                </div>

                <div className='w-full flex  py-1 mt-4 gap-5 flex-col sm:flex-row'>
                    {/* <div className='w-full flex flex-col '>

                        <label className='text-sm font-medium text-gray-600 px-2'>SM Correction Doc URL</label>
                        <input disabled={!isRegUser && selectedEntry?.addedBy != userEmail} className='p-2 border-2 border-gray-100 rounded-xl shadow text-sm' type='text' onChange={(e) => { setSmDoc(e.target.value) }} value={smDoc}></input>

                    </div> */}

                    {/* <div className='w-full flex flex-col '>

                        <label className='text-sm font-medium text-gray-600 px-2'>Assign to</label>
                        <input className='p-2 border-2 border-gray-100 rounded-xl shadow text-sm' type='text' list='assign' onChange={(e) => { setassign_to(e.target.value) }} value={assigned_to}>
                        </input>
                        <datalist id='assign'>
                            {userlist.map((item, index) => (
                                <option key={index} value={item}>{item}</option>
                            ))}
                        </datalist>
                    </div> */}

                    <div className={`w-full   ${isRegUser ? "flex flex-col" : "hidden"} `}>
                        <label className='text-sm font-medium text-gray-600 px-2'>Dead line</label>
                        <input className={`p-2 border-2  ${deadline_error ? "border-red-200" : "border-gray-100"} rounded-xl shadow text-sm text-red-600 `} type='date' onChange={(e) => { setSmDeadline(e.target.value) }} value={Smdeadline}></input>
                    </div>

                </div>

                {smPostUrl && (
                    <div className="w-full border-t border-gray-100 pt-2 mt-2 mb-3
                        flex flex-col sm:flex-row sm:items-center gap-2">

                        {/* Icon + URL text */}
                        <div className="flex items-center gap-2 flex-1 min-w-0">
                            <span className="text-blue-500 text-sm flex-shrink-0">📱</span>
                            <span className="text-xs font-medium text-gray-700 flex-shrink-0">SM Post:</span>
                            <a
                                href={smPostUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-xs text-blue-600 hover:text-blue-800 underline truncate"
                                title={smPostUrl}
                            >
                                {smPostUrl}
                            </a>
                        </div>

                        {/* Action buttons */}
                        <div className="flex gap-2 flex-shrink-0">
                            <a
                                href={smPostUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-xs bg-blue-50 hover:bg-blue-100 text-blue-700
                                    border border-blue-200 rounded-lg px-2.5 py-1 flex items-center gap-1"
                            >
                                🔗 View SM Post
                            </a>
                            <button
                                type="button"
                                onClick={async (e) => {
                                    e.preventDefault();
                                    try {
                                        await navigator.clipboard.writeText(smPostUrl);
                                        setCopyStatus('Copied!');
                                        setTimeout(() => setCopyStatus(''), 2000);
                                    } catch {
                                        setCopyStatus('Failed to copy');
                                        setTimeout(() => setCopyStatus(''), 2000);
                                    }
                                }}
                                className="text-xs bg-gray-50 hover:bg-gray-100 text-gray-700
                                    border border-gray-200 rounded-lg px-2.5 py-1 flex items-center gap-1"
                            >
                                📋 {copyStatus || 'Copy'}
                            </button>
                        </div>
                    </div>
                )}



                <div className='text-xs p-2'>
                    <h1 >SM Status: {assign_to.length > 0 && sm_status !== 'Posted' && (newlyAssigned || sm_status === 'No Post') ? 'Working' : sm_status}</h1>

                </div>

                <div className={`text-xs text-red-800 p-2 ${isRegUser ? "hidden" : "flex"}`}>
                    <h1 >Deadline: {Smdeadline}</h1>

                </div>

                <div className='w-full flex flex-col py-1 mt-4'>
                    <label className='text-sm font-medium text-gray-600 px-2'>Assign to</label>
                    <input className={`p-2 border-2 border-gray-100 rounded-xl shadow text-sm ${isRegUser && role === "admin" ? "" : "hidden"}`} type='text' list='assign'
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && e.currentTarget.value.trim() !== "") {
                                if (!assign_to.includes(e.currentTarget.value.trim())) {
                                    setAssignTo([...assign_to, e.currentTarget.value.trim()]);
                                    e.currentTarget.value = "";
                                } else {
                                    e.currentTarget.value = "";
                                }
                            }
                        }}

                        onBlur={(e) => {
                            const value = e.currentTarget.value.trim();
                            if (value !== "" && !assign_to.includes(value)) {
                                setAssignTo([...assign_to, value]);
                            }
                            e.currentTarget.value = "";
                        }}


                    >
                    </input>
                    <datalist id='assign'>
                        {userlist.map((item, index) => (
                            <option key={index} value={item}>{item}</option>
                        ))}
                    </datalist>
                    <div className='text-xs text-gray-500 px-2 flex gap-2 mt-4 flex-wrap'>
                        {assign_to.map((item, index) => (
                            <div className='border-2 p-2 flex gap-2 rounded-2xl' key={index}>
                                <div>{item}</div>
                                <div className='cursor-pointer' onClick={() => setAssignTo(assign_to.filter((_, i) => i !== index))}
                                >x</div>
                            </div>
                        ))}
                    </div>


                </div>



                <div className='w-full flex  py-1 mt-4 gap-5 flex-col sm:flex-row'>
                    <div className='w-full flex flex-col '>

                        <label className='text-sm font-medium text-gray-600 px-2' ><a className={`${url.includes("http") ? "flex" : "hidden"}`} href={url} target="_blank">URL 🔗</a> <p className={`${url.includes("http") ? "hidden" : "flex"}`}>URL</p></label>
                        <input disabled={!isRegUser && selectedEntry?.addedBy != userEmail} className={`p-2 border-2 border-gray-100  rounded-xl shadow text-sm`} type='text' onChange={(e) => { setUrl(e.target.value) }} value={url}></input>
                        {canUpload && uploadButton('file', url)}
                    </div>
                    <div className='w-full flex flex-col '>

                        <label className='text-sm font-medium text-gray-600 px-2'>Image URL</label>
                        <input disabled={!isRegUser && selectedEntry?.addedBy != userEmail} className={`p-2 border-2  rounded-xl shadow text-sm ${imgUrl_error ? 'border-red-300' : "border-gray-100"}`} type='text' onChange={(e) => { setImgUrl(e.target.value) }} value={imgUrl}></input>
                        {canUpload && uploadButton('image', imgUrl)}
                        {cropFile && (
                            <ImageCropModal
                                file={cropFile}
                                onCrop={(f) => uploadSelected(f, 'image')}
                                onUseOriginal={(f) => uploadSelected(f, 'image')}
                                onCancel={() => setCropFile(null)}
                            />
                        )}
                    </div>

                </div>

                {/* Only for items marked "Banner" on the newsletter page */}
                {selectedEntry?.wtwBanner && (
                    <div className='w-full flex flex-col py-1 mt-4'>
                        <label className='text-sm font-medium text-gray-600 px-2'>Banner image URL_</label>
                        <p className='text-xs text-blue-700 px-2'>
                            Shown full width and uncropped in the newsletter, in place of the image above. Leave empty to use the image above.
                        </p>
                        <input disabled={!isRegUser && selectedEntry?.addedBy != userEmail} className='p-2 border-2 border-gray-100 rounded-xl shadow text-sm' type='text' onChange={(e) => { setBannerUrl(e.target.value) }} value={bannerUrl}></input>
                        {canUpload && uploadButton('banner', bannerUrl)}
                    </div>
                )}


                <div className='w-full flex flex-col py-1 mt-4'>
                    <div className='flex items-center justify-start gap-5 px-2 '>
                        <label className='text-sm font-medium text-gray-600'>Description</label>
                        {canAiEdit && (
                            <button
                                type='button'
                                onClick={openAiAsk}
                                disabled={aiBusy || aiAskMax !== null || !description.trim()}
                                title='Simplified Rewriting and Editing Operator'
                                aria-label='AI edit description'
                                className='flex items-center gap-1 text-xs text-violet-600 hover:text-violet-800 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed'
                            >
                                <Sparkles size={14} className={aiBusy ? 'animate-pulse' : ''} />
                                {aiBusy ? 'Editing…' : 'Edit with SREO'}
                            </button>
                        )}
                        
                    </div>
                    <div>
                        {aiAskMax !== null && (() => {
                            const n = Number(aiAskMax)
                            const valid = Number.isInteger(n) && n >= 20 && n <= 10000
                            return (
                                <form
                                    onSubmit={(e) => { e.preventDefault(); if (valid) aiEditDescription(n) }}
                                    className='mt-1 mx-2 flex items-center gap-2 flex-wrap text-xs bg-violet-50 border border-violet-200 text-violet-800 rounded-lg px-2 py-2'
                                >
                                    <label htmlFor='ai-max-chars'>Target maximum characters:</label>
                                    <input
                                        id='ai-max-chars'
                                        type='number'
                                        min={20}
                                        max={10000}
                                        autoFocus
                                        value={aiAskMax}
                                        onChange={(e) => setAiAskMax(e.target.value)}
                                        onKeyDown={(e) => { if (e.key === 'Escape') setAiAskMax(null) }}
                                        className='w-24 px-2 py-1 border border-violet-200 rounded-md bg-white text-gray-800'
                                    />
                                    <span className='text-violet-600'>now {charCount(aiPair && getAiView() ? aiPair.original : description)}{hasReadMore() ? `, Read More cuts at ${READ_MORE_MAX_CHARS}` : ''}</span>
                                    <div className='ml-auto flex gap-2'>
                                        <button type='button' onClick={() => setAiAskMax(null)} className='px-2 py-1 rounded-md border border-violet-200 bg-white hover:bg-violet-100'>
                                            Cancel
                                        </button>
                                        <button type='submit' disabled={!valid} className='flex items-center gap-1 px-2 py-1 rounded-md bg-violet-600 text-white hover:bg-violet-700 disabled:opacity-40 disabled:cursor-not-allowed'>
                                            <Sparkles size={12} /> Edit
                                        </button>
                                    </div>
                                </form>
                            )
                        })()}
                    </div>
                    <p className='text-xs text-blue-700 px-2'>
                        Provide a brief description of the publication or event. Please write any instructions for the Communications team in the Remarks field only.
                    </p>
                    <div className='relative' aria-busy={aiBusy}>
                        <FormattedTextarea disabled={aiBusy || (!isRegUser && selectedEntry?.addedBy != userEmail)} className={`w-full p-2 border-2 rounded-xl shadow text-sm ${dec_error ? 'border-red-500' : "border-gray-100"}`} onChange={setDescription} value={description} />
                        {aiBusy && <div className='ai-shimmer pointer-events-none absolute inset-x-0 bottom-0 top-0 rounded-xl' aria-hidden='true' />}
                    </div>
                    {(() => {
                        const count = charCount(description)
                        const over = hasReadMore() && count > READ_MORE_MAX_CHARS
                        return (
                            <p className={`mt-1 px-2 text-xs text-right ${over ? 'text-blue-700' : 'text-gray-500'}`} aria-live='polite'>
                                {count} character{count === 1 ? '' : 's'}

                            </p>
                            // <p className={`mt-1 px-2 text-xs text-right ${over ? 'text-amber-700' : 'text-gray-500'}`} aria-live='polite'>
                            //     {count} character{count === 1 ? '' : 's'}
                            //     {over && ` · the newsletter shows the first ${READ_MORE_MAX_CHARS}, then "Read More"`}
                            // </p>
                        )
                    })()}

                    {aiPair && getAiView() && !aiBusy && (
                        <div className='mt-1 mx-2 flex items-center justify-between gap-2 flex-wrap text-xs bg-violet-50 border border-violet-200 text-violet-800 rounded-lg px-2 py-1'>
                            <span>
                                {getAiView() === 'edited' ? 'Showing the AI-edited version.' : 'Showing your original. The AI version is kept.'}
                            </span>
                            <div className='flex rounded-md border border-violet-200 overflow-hidden' role='group' aria-label='Description version'>
                                <button
                                    type='button'
                                    onClick={() => setDescription(aiPair.original)}
                                    aria-pressed={getAiView() === 'original'}
                                    className={`px-2 py-0.5 ${getAiView() === 'original' ? 'bg-violet-600 text-white' : 'bg-white text-violet-700 hover:bg-violet-100'}`}
                                >
                                    Original
                                </button>
                                <button
                                    type='button'
                                    onClick={() => setDescription(aiPair.edited)}
                                    aria-pressed={getAiView() === 'edited'}
                                    className={`px-2 py-0.5 border-l border-violet-200 ${getAiView() === 'edited' ? 'bg-violet-600 text-white' : 'bg-white text-violet-700 hover:bg-violet-100'}`}
                                >
                                    SREO edited
                                </button>
                            </div>
                        </div>
                    )}
                    {aiError && <p className='mt-1 px-2 text-xs text-red-600'>{aiError}</p>}
                </div>


                <div className='w-full flex  py-1 mt-4 gap-5 flex-col sm:flex-row'>
                    <div className='w-full flex flex-col '>

                        <label className='text-sm font-medium text-gray-600 px-2'>Category</label>
                        <select disabled={!isRegUser && selectedEntry?.addedBy != userEmail}
                            className={`p-2 border-2 ${categorry_error ? "border-red-200" : "border-gray-100"} rounded-xl shadow text-sm`}
                            value={category}
                            onChange={(e) => { setCategory(e.target.value) }}
                        >
                            <option value="">Select category…</option>
                            {category && !categorylist.includes(category) && (
                                <option value={category} className="italic">{category} (legacy — please pick a new value)</option>
                            )}
                            {categorylist.map((c) => (
                                <option key={c} value={c}>{c}</option>
                            ))}
                        </select>

                    </div>
                    <div className='w-full flex flex-col '>

                        <label className='text-sm font-medium text-gray-600 px-2'>Platform</label>

                        <input disabled={!isRegUser && selectedEntry?.addedBy != userEmail} className={`p-2 border-2  rounded-xl shadow text-sm ${platform_error ? "border-red-200" : "border-gray-100"} `} type='text' list='platform' onChange={(e) => { setPlatform(e.target.value) }} value={platform}>
                        </input>
                        <datalist id='platform'>
                            {platformlist.map((item, index) => (
                                <option key={index} value={item}>{item}</option>
                            ))}
                        </datalist>
                    </div>

                </div>

                <div className='w-full flex flex-col py-1 mt-4'>
                    <label className='text-sm font-medium text-gray-600 px-2'>Tags</label>
                    <TagInput
                        disabeled={!isRegUser && selectedEntry?.addedBy != userEmail}
                        value={tags}
                        onChange={setTags}
                        suggestions={tagSuggestions}
                        maxTags={5}
                        minTags={2}
                    />
                </div>

                <div className='w-full flex flex-col py-1 mt-4'>
                    <div className='flex flex-row gap-4 items-center'>
                        <label className='text-sm font-medium text-gray-600 px-2 cursor-copy' onClick={() => { copy_mentions_clipboard(mentionstring) }}>Mentions ⧉ </label>
                        <div className={`${isshowcopy ? "flex" : "hidden"} text-sm text-green-700`}>Copied</div>
                    </div>

                    {/* <input disabled={!isRegUser && selectedEntry?.addedBy!=userEmail} className='p-2 border-2 border-gray-100 rounded-xl shadow text-sm' type='text' list='mentions' onKeyDown={(e) => {
                        if ((e.key === 'Enter' || e.key === ',' ) && e.currentTarget.value.trim() !== "") {
                            if (!mentions.includes(e.currentTarget.value.trim())) {
                                setMentions([...mentions, e.currentTarget.value.trim()]);
                                e.currentTarget.value = "";
                            } else {
                                e.currentTarget.value = "";
                            }
                        }
                    }}  >
                    </input> */}

                    <input
                        disabled={!isRegUser && selectedEntry?.addedBy != userEmail}
                        className={`p-2 border-2  rounded-xl shadow text-sm ${mention_error ? 'border-red-300' : 'border-gray-100'}`}
                        type='text'
                        list='mentions'
                        onKeyDown={(e) => {
                            if ((e.key === 'Enter' || e.key === ',') && e.currentTarget.value.trim() !== "") {
                                e.preventDefault();
                                if (!mentions.includes(e.currentTarget.value.trim())) {
                                    setMentions([...mentions, e.currentTarget.value.trim()]);
                                }
                                e.currentTarget.value = "";
                            }
                        }}
                        onBlur={(e) => {
                            const value = e.currentTarget.value.trim();
                            if (value !== "" && !mentions.includes(value)) {
                                setMentions([...mentions, value]);
                            }
                            e.currentTarget.value = "";
                        }}
                    />



                    <datalist id='mentions'>
                        {mentionlist.map((item, index) => (
                            <option key={index} value={item}>{item}</option>
                        ))}
                    </datalist>
                    <div className='text-xs text-gray-500 px-2 flex gap-2 mt-4 flex-wrap'>
                        {mentions.map((item, index) => (
                            <div className='border-2 p-2 flex gap-2 rounded-2xl' key={index}>
                                <div>{item}</div>
                                <div className='cursor-pointer' onClick={() => { if (!isRegUser && selectedEntry?.addedBy != userEmail) { return } setMentions(mentions.filter((_, i) => i !== index)) }}
                                >x</div>
                            </div>
                        ))}
                    </div>


                </div>

                <div className='w-full flex flex-col py-1 mt-4'>
                    <label className='text-sm font-medium text-gray-600 px-2'>Remarks</label>
                    <textarea disabled={!isRegUser && selectedEntry?.addedBy != userEmail} className='p-2 border-2 border-gray-100 rounded-xl shadow text-sm' onChange={(e) => { setRemarks(e.target.value) }} value={remarks}></textarea>
                </div>


                <div className={`w-full flex flex-col justify-center gap-4 py-1 mt-4  sm:flex-row ${isRegUser || selectedEntry?.addedBy === userEmail ? "flex" : "hidden"}`}>
                    <div className='px-4 py-2 border-2 border-orange-300 shadow hover:bg-orange-500 hover:text-white rounded-2xl cursor-pointer text-center' onClick={() => { closeForm(); }}>Cancel</div>

                    <div className='px-4 py-2 border-2 border-red-300 shadow hover:bg-red-500 hover:text-white rounded-2xl cursor-pointer text-center' onClick={() => { setIscnfwindowopen(true) }}>Delete</div>

                    {isRegUser && selectedEntry?.wtw_status !== false && showSkipWTW && (
                        <div className='px-4 py-2 border-2 border-gray-300 shadow hover:bg-gray-500 hover:text-white rounded-2xl cursor-pointer text-center' title='Leave this item out of the WTW newsletter' onClick={() => { skipWtw() }}>Skip WTW</div>
                    )}

                    <div className={`px-4 py-2 border-2 border-green-300 shadow rounded-2xl text-center ${updateBtnText === 'Updating...' ? 'opacity-60 cursor-not-allowed' : 'hover:bg-green-500 hover:text-white cursor-pointer'}`} onClick={() => { processDBpush() }}>{updateBtnText}</div>
                </div>




            </div>

            {showHistory && canSeeHistory && selectedEntry?.id && (
                <ItemHistoryPopup itemId={selectedEntry.id} itemTitle={selectedEntry.title} nameOf={(e: string) => users.find((u) => u.email === e)?.displayName || e}
                    onClose={() => setShowHistory(false)} />
            )}

            {smCalPrompt && (
                <div className='fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40' role='dialog' aria-modal='true' aria-labelledby='smcal-prompt-title'>
                    <div className='bg-white rounded-2xl shadow-2xl w-full max-w-md p-5 sm:p-6 flex flex-col gap-4'>
                        <h2 id='smcal-prompt-title' className='text-lg font-bold text-gray-800'>Add to SM Cal now?</h2>
                        <div className='text-sm text-gray-600 flex flex-col gap-1'>
                            <p>There is no SM Cal post for <b>{renderFormatted(title)}</b> yet.</p>
                            <p className='text-xs text-gray-500'>If you skip this, it stays under Pending Tasks on SM Cal so you can create the post later.</p>
                        </div>
                        <div className='flex flex-col-reverse sm:flex-row sm:justify-end gap-2'>
                            <button type='button' onClick={() => answerSmCalPrompt(false)} className='px-4 py-2 text-sm text-gray-600 border border-gray-200 rounded-xl hover:bg-gray-50'>
                                Not now
                            </button>
                            <button type='button' autoFocus onClick={() => answerSmCalPrompt(true)} className='px-5 py-2 text-sm font-medium text-white bg-blue-600 rounded-xl hover:bg-blue-700'>
                                Add to SM Cal
                            </button>
                        </div>
                    </div>
                </div>
            )}

            <div className={`absolute top-0 left-0 w-full border-2 h-full justify-center  z-40 ${iscnfwindowopen ? 'flex' : 'hidden'}`}>
                <div className='bg-black absolute top-0 right-0 w-full h-full z-41 opacity-35'></div>
                <div className='bg-white p-4 absolute top-1/2 left-1/2 m-4 rounded-lg shadow-lg z-50 flex flex-col gap-4 -translate-x-1/2 -translate-y-1/2'>
                    <label className='text-sm font-medium text-gray-600 px-2'>Enter your key</label>
                    <p className='text-sm'>
                        {username}, heads up for your permission on changing the database. The data will be deleted permanently. Write &apos;delete&apos; and click on confirm.
                    </p>
                    <input className='p-2 border-2 border-gray-100 rounded-xl shadow text-sm text-red-400' type='text' onChange={(e) => { setcnfkey(e.target.value) }} value={cnfkey}></input>
                    <div className='w-full p-4 flex flex-row gap-4 justify-between'>
                        <div className='px-4 text-center py-2 border-2 border-orange-300 shadow hover:bg-orange-500 hover:text-white rounded-2xl cursor-pointer' onClick={() => { setIscnfwindowopen(false) }}>Cancel</div>

                        <div className='px-4 text-center py-2 border-2 border-red-300 shadow hover:bg-red-500 hover:text-white rounded-2xl cursor-pointer' onClick={() => { verifykey() }}>Confirm</div>
                    </div>

                </div>
            </div>

        </div>
    )
}

export default Editform
