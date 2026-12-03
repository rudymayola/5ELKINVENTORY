"use client";

import Image from "next/image";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import type { User } from "@supabase/supabase-js";
import { QRCodeSVG } from "qrcode.react";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

type Item = { id:number; name:string; sku:string; category:string; stations:string; quantity:number; price:number; status:"In Stock"|"Low Stock"|"Out of Stock" };
type StationEquipment = { cpu:number; monitor1:number; monitor2:number; headset:number; camera:number; mouse:number; keyboard:number };
type CpuRecord = { id:number; number:string; brand:string; price:number; purchaseDate:string; supplier:string };
type MonitorRecord = { id:number; number:string; brand:string; size:string; price:number; purchaseDate:string; supplier:string };
type PeripheralRecord = { id:number; number:string; brand:string; price:number; purchaseDate:string; supplier:string };
type SupplierRecord = { id:number; name:string; contact:string; email:string; phone:string; address:string };
type BrandRecord = { id:number; name:string };
type EmployeeRecord = { id:number; firstName:string; lastName:string; photo:string };
type ActivityAction = "Added"|"Edited"|"Deleted";
type ActivityRecord = { id:string; action:ActivityAction; entity:string; label:string; timestamp:string; actor?:string };
type InventoryRole = "admin"|"user";
type UserProfile = { id:string; email:string|null; role:InventoryRole; created_at:string };
const assetPages=["CPU","Monitor","Headset","Camera","Mouse","Keyboard"] as const;
const authShowcasePhotos=["/auth-showcase-event.jpg","/auth-showcase-office.png"];
const EMPLOYEE_PHOTO_BUCKET="employee-photos";
const EMPLOYEE_PHOTO_MAX_BYTES=1024*1024;
const EMPLOYEE_PHOTO_MAX_DIMENSION=640;
const EMPLOYEE_PHOTO_URL_TTL_SECONDS=60*60;
const EMPLOYEE_PHOTO_URL_REFRESH_MS=45*60*1000;
type CsvEquipmentKind = "Monitor"|"Headset"|"Camera"|"Mouse"|"Keyboard";
type AssignableEquipmentKind = CsvEquipmentKind|"CPU";
type EquipmentStatusFilter = "All"|"Deployed"|"Vacant";
type CsvEquipmentRow = { number:string; brand:string; size:string; price:number; purchaseDate:string; supplier:string };
type InventorySnapshot = {
  items:Item[];
  stationsByFloor:Record<string,string[]>;
  stationEquipment:Record<string,StationEquipment>;
  cpus:CpuRecord[];
  suppliers:SupplierRecord[];
  stationCpuAssignments:Record<string,string>;
  monitors:MonitorRecord[];
  stationMonitorAssignments:Record<string,{monitor1:string;monitor2:string}>;
  stationEmployeeAssignments:Record<string,string>;
  stationPeripheralAssignments:Record<string,{headset:string;camera:string;mouse:string;keyboard:string}>;
  brands:BrandRecord[];
  employees:EmployeeRecord[];
  headsets:PeripheralRecord[];
  cameras:PeripheralRecord[];
  mice:PeripheralRecord[];
  keyboards:PeripheralRecord[];
  activities:ActivityRecord[];
};
const seedItems: Item[] = [];
const emptyEquipment: StationEquipment = {cpu:0,monitor1:0,monitor2:0,headset:0,camera:0,mouse:0,keyboard:0};

function getCurrentTime():number {
  return Date.now();
}

function stationQrAssetDetails(record:CpuRecord|MonitorRecord|PeripheralRecord|undefined,number:string) {
  if(!number)return null;
  if(!record)return {number};
  return {
    number:record.number,
    brand:record.brand,
    ...("size" in record?{size:record.size}:{}),
    price:record.price,
    purchaseDate:record.purchaseDate,
    supplier:record.supplier
  };
}

function getErrorMessage(error:unknown,fallback:string):string {
  if(typeof error==="string"&&error.trim())return error;
  if(error&&typeof error==="object"&&"message" in error&&typeof error.message==="string"&&error.message.trim())return error.message;
  if(error&&typeof error==="object"&&"code" in error&&typeof error.code==="string")return `${fallback} (code: ${error.code})`;
  return fallback;
}

function isLegacyEmployeePhoto(photo:string):boolean {
  return /^data:image\/[a-zA-Z0-9.+-]+;base64,/.test(photo);
}

function isStoredEmployeePhoto(photo:string):boolean {
  return /^[0-9a-f-]{36}\/\d+-[0-9a-f-]{36}\.jpg$/i.test(photo);
}

function employeePhotoDataUrlToFile(photo:string):File {
  const [metadata,encoded]=photo.split(",",2);
  const mimeType=metadata.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64$/i)?.[1];
  if(!mimeType||!encoded)throw new Error("An existing employee photo is not a valid image.");
  const binary=atob(encoded);
  const bytes=new Uint8Array(binary.length);
  for(let index=0;index<binary.length;index++)bytes[index]=binary.charCodeAt(index);
  return new File([bytes],"employee-photo",{type:mimeType});
}

async function compressEmployeePhoto(file:File):Promise<File> {
  if(!file.type.startsWith("image/"))throw new Error("Choose a valid image file.");
  const bitmap=await createImageBitmap(file);
  try{
    const scale=Math.min(1,EMPLOYEE_PHOTO_MAX_DIMENSION/Math.max(bitmap.width,bitmap.height));
    const canvas=document.createElement("canvas");
    canvas.width=Math.max(1,Math.round(bitmap.width*scale));
    canvas.height=Math.max(1,Math.round(bitmap.height*scale));
    const context=canvas.getContext("2d");
    if(!context)throw new Error("Could not prepare the employee photo for upload.");
    context.drawImage(bitmap,0,0,canvas.width,canvas.height);
    const blob=await new Promise<Blob>((resolve,reject)=>{
      canvas.toBlob(result=>result?resolve(result):reject(new Error("Could not compress the employee photo.")),"image/jpeg",0.78);
    });
    if(blob.size>EMPLOYEE_PHOTO_MAX_BYTES)throw new Error("The compressed photo is still too large. Choose a smaller image.");
    return new File([blob],"employee-photo.jpg",{type:"image/jpeg"});
  }finally{
    bitmap.close();
  }
}

function normalizeInventorySnapshot(value:unknown):InventorySnapshot {
  const source=value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};
  const array=<T,>(key:keyof InventorySnapshot):T[]=>Array.isArray(source[key])?source[key] as T[]:[];
  const record=<T extends object>(key:keyof InventorySnapshot,fallback:T):T=>{
    const candidate=source[key];
    return candidate&&typeof candidate==="object"&&!Array.isArray(candidate)?candidate as T:fallback;
  };
  const stationEquipment=record<Record<string,StationEquipment>>("stationEquipment",{});
  Object.keys(stationEquipment).forEach(key=>{
    stationEquipment[key]={...emptyEquipment,...stationEquipment[key]};
  });
  const stationPeripheralAssignments=record<Record<string,{headset:string;camera:string;mouse:string;keyboard:string}>>("stationPeripheralAssignments",{});
  Object.keys(stationPeripheralAssignments).forEach(key=>{
    stationPeripheralAssignments[key].camera=stationPeripheralAssignments[key].camera||"";
  });
  return {
    items:array<Item>("items"),
    stationsByFloor:record("stationsByFloor",{"12 Floor":[],"15 Floor":[]}),
    stationEquipment,
    cpus:array<CpuRecord>("cpus"),
    suppliers:array<SupplierRecord>("suppliers"),
    stationCpuAssignments:record("stationCpuAssignments",{}),
    monitors:array<MonitorRecord>("monitors"),
    stationMonitorAssignments:record("stationMonitorAssignments",{}),
    stationEmployeeAssignments:record("stationEmployeeAssignments",{}),
    stationPeripheralAssignments,
    brands:array<BrandRecord>("brands"),
    employees:array<EmployeeRecord>("employees"),
    headsets:array<PeripheralRecord>("headsets"),
    cameras:array<PeripheralRecord>("cameras"),
    mice:array<PeripheralRecord>("mice"),
    keyboards:array<PeripheralRecord>("keyboards"),
    activities:array<ActivityRecord>("activities")
  };
}

function parseCsvRows(contents:string) {
  const rows:string[][]=[];
  let row:string[]=[];
  let field="";
  let quoted=false;
  for(let index=0;index<contents.length;index++){
    const character=contents[index];
    if(quoted){
      if(character==='"'&&contents[index+1]==='"'){
        field+='"';
        index++;
      }else if(character==='"'){
        quoted=false;
      }else{
        field+=character;
      }
    }else if(character==='"'){
      if(field.length)throw new Error("CSV contains a quote in an unquoted field.");
      quoted=true;
    }else if(character===","){
      row.push(field);
      field="";
    }else if(character==="\n"||character==="\r"){
      row.push(field);
      rows.push(row);
      row=[];
      field="";
      if(character==="\r"&&contents[index+1]==="\n")index++;
    }else{
      field+=character;
    }
  }
  if(quoted)throw new Error("CSV contains an unclosed quoted field.");
  if(field.length||row.length){
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function Icon({name,size=18}:{name:string;size?:number}) {
  const paths:Record<string,ReactNode> = {
    grid:<><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></>,
    box:<><path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/></>,
    assets:<><path d="m12 3 9 5-9 5-9-5 9-5z"/><path d="m3 12 9 5 9-5"/><path d="m3 16 9 5 9-5"/></>,
    chevron:<path d="m9 18 6-6-6-6"/>,
    chart:<><path d="M3 3v18h18"/><path d="M7 16l4-4 3 3 5-7"/></>,
    cpu:<><rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M9 1v4M15 1v4M9 19v4M15 19v4M1 9h4M1 15h4M19 9h4M19 15h4"/></>,
    qr:<><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="5" y="5" width="3" height="3"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="16" y="5" width="3" height="3"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="5" y="16" width="3" height="3"/><path d="M14 14h3v3h-3zM19 14h2M19 16v2M14 20h3M20 20v1"/></>,
    monitor:<><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></>,
    headset:<><path d="M4 14v-2a8 8 0 0 1 16 0v2"/><path d="M4 14h3v6H5a1 1 0 0 1-1-1v-5zM20 14h-3v6h2a1 1 0 0 0 1-1v-5z"/><path d="M16 19c0 2-2 3-4 3"/></>,
    camera:<><path d="M4 7h4l2-3h4l2 3h4v12H4z"/><circle cx="12" cy="13" r="3"/></>,
    mouse:<><rect x="7" y="2" width="10" height="20" rx="5"/><path d="M12 2v7M7 9h10"/></>,
    keyboard:<><rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M6 14h.01M10 14h8"/></>,
    users:<><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></>,
    search:<><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></>,
    plus:<><path d="M12 5v14M5 12h14"/></>,
    filter:<><path d="M4 5h16M7 12h10M10 19h4"/></>,
    upload:<><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 20h16"/></>,
    download:<><path d="M12 4v12"/><path d="m7 11 5 5 5-5"/><path d="M4 20h16"/></>,
    more:<><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></>,
    logout:<><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/><path d="M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6"/></>,
    edit:<><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></>,
    delete:<><path d="M3 6h18M8 6V3h8v3M19 6l-1 15H6L5 6M10 11v6M14 11v6"/></>,
    bell:<><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function RowActions({onEdit,onDelete,label,showLabels=false,canDelete=true}:{onEdit:()=>void;onDelete:()=>void;label:string;showLabels?:boolean;canDelete?:boolean}) {
  return <div className="row-actions" aria-label={`Actions for ${label}`}>
    <button type="button" className={`row-action-icon edit-action${showLabels?" labeled":""}`} onClick={onEdit} title={`Edit ${label}`} aria-label={`Edit ${label}`}><Icon name="edit" size={15}/>{showLabels&&<span>Edit</span>}</button>
    {canDelete&&<button type="button" className={`row-action-icon delete-action${showLabels?" labeled":""}`} onClick={onDelete} title={`Delete ${label}`} aria-label={`Delete ${label}`}><Icon name="delete" size={15}/>{showLabels&&<span>Delete</span>}</button>}
  </div>;
}

export default function Home() {
  const supabase=useMemo(()=>getSupabaseBrowserClient(),[]);
  const [items,setItems]=useState<Item[]>(seedItems);
  const [activityLog,setActivityLog]=useState<ActivityRecord[]>([]);
  const [user,setUser]=useState<User|null>(null);
  const [userRole,setUserRole]=useState<InventoryRole|null>(null);
  const [userProfiles,setUserProfiles]=useState<UserProfile[]>([]);
  const [userRoleDrafts,setUserRoleDrafts]=useState<Record<string,InventoryRole>>({});
  const [userManagementLoading,setUserManagementLoading]=useState(false);
  const [userManagementError,setUserManagementError]=useState("");
  const [roleChangeBusyUserId,setRoleChangeBusyUserId]=useState<string|null>(null);
  const [authLoading,setAuthLoading]=useState(()=>supabase!==null);
  const [authBusy,setAuthBusy]=useState(false);
  const [signOutConfirmOpen,setSignOutConfirmOpen]=useState(false);
  const [authMode,setAuthMode]=useState<"signIn"|"signUp">("signIn");
  const [authShowcaseIndex,setAuthShowcaseIndex]=useState(0);
  const [authError,setAuthError]=useState("");
  const [authMessage,setAuthMessage]=useState("");
  const [cloudLoadError,setCloudLoadError]=useState("");
  const [cloudSaveError,setCloudSaveError]=useState("");
  const [databaseSetupRequired,setDatabaseSetupRequired]=useState(false);
  const [saveRetry,setSaveRetry]=useState(0);
  const [search,setSearch]=useState("");
  const [category,setCategory]=useState("All station numbers");
  const [modalOpen,setModalOpen]=useState(false);
  const [activePage,setActivePage]=useState("Dashboard");
  const [assetsMenuOpen,setAssetsMenuOpen]=useState(false);
  const [selectedFloor,setSelectedFloor]=useState("12 Floor");
  const [stationsByFloor,setStationsByFloor]=useState<Record<string,string[]>>({"12 Floor":[],"15 Floor":[]});
  const [stationName,setStationName]=useState("");
  const [stationFormOpen,setStationFormOpen]=useState(false);
  const stationImportRef=useRef<HTMLInputElement>(null);
  const cpuImportRef=useRef<HTMLInputElement>(null);
  const [selectedStation,setSelectedStation]=useState<string|null>(null);
  const [qrStation,setQrStation]=useState<{floor:string;name:string}|null>(null);
  const [stationEquipment,setStationEquipment]=useState<Record<string,StationEquipment>>({});
  const [cpus,setCpus]=useState<CpuRecord[]>([]);
  const [cpuStatusFilter,setCpuStatusFilter]=useState<"All"|"Deployed"|"Vacant">("All");
  const [cpuSearch,setCpuSearch]=useState("");
  const [equipmentFilters,setEquipmentFilters]=useState<Record<CsvEquipmentKind,{search:string;status:EquipmentStatusFilter}>>({
    Monitor:{search:"",status:"All"},
    Headset:{search:"",status:"All"},
    Camera:{search:"",status:"All"},
    Mouse:{search:"",status:"All"},
    Keyboard:{search:"",status:"All"}
  });
  const [cpuModalOpen,setCpuModalOpen]=useState(false);
  const [suppliers,setSuppliers]=useState<SupplierRecord[]>([]);
  const [supplierModalOpen,setSupplierModalOpen]=useState(false);
  const [monitors,setMonitors]=useState<MonitorRecord[]>([]);
  const [monitorModalOpen,setMonitorModalOpen]=useState(false);
  const [hydrated,setHydrated]=useState(false);
  const [storageError,setStorageError]=useState<{message:string;stage:"load"|"save"}|null>(null);
  const [loadRetry,setLoadRetry]=useState(0);
  const [inventoryReadyForUserId,setInventoryReadyForUserId]=useState<string|null>(null);
  const [stationCpuAssignments,setStationCpuAssignments]=useState<Record<string,string>>({});
  const [stationMonitorAssignments,setStationMonitorAssignments]=useState<Record<string,{monitor1:string;monitor2:string}>>({});
  const [stationEmployeeAssignments,setStationEmployeeAssignments]=useState<Record<string,string>>({});
  const [stationPeripheralAssignments,setStationPeripheralAssignments]=useState<Record<string,{headset:string;camera:string;mouse:string;keyboard:string}>>({});
  const [brands,setBrands]=useState<BrandRecord[]>([]);
  const [brandModalOpen,setBrandModalOpen]=useState(false);
  const [editingCpu,setEditingCpu]=useState<CpuRecord|null>(null);
  const [editingMonitor,setEditingMonitor]=useState<MonitorRecord|null>(null);
  const [editingSupplier,setEditingSupplier]=useState<SupplierRecord|null>(null);
  const [editingBrand,setEditingBrand]=useState<BrandRecord|null>(null);
  const [editingItem,setEditingItem]=useState<Item|null>(null);
  const [editingStation,setEditingStation]=useState<string|null>(null);
  const [stationEditChoice,setStationEditChoice]=useState<{name:string;floor:string}|null>(null);
  const [stationDetailsModalOpen,setStationDetailsModalOpen]=useState(false);
  const [stationDetailsViewOpen,setStationDetailsViewOpen]=useState(false);
  const [employees,setEmployees]=useState<EmployeeRecord[]>([]);
  const [employeeModalOpen,setEmployeeModalOpen]=useState(false);
  const [editingEmployee,setEditingEmployee]=useState<EmployeeRecord|null>(null);
  const [employeePhotoUrls,setEmployeePhotoUrls]=useState<Record<string,string>>({});
  const [employeePhotoUploadError,setEmployeePhotoUploadError]=useState("");
  const [employeePhotoUrlError,setEmployeePhotoUrlError]=useState("");
  const [employeeStorageCleanupError,setEmployeeStorageCleanupError]=useState("");
  const [employeePhotoBusy,setEmployeePhotoBusy]=useState(false);
  const [employeePhotoMigrationRetry,setEmployeePhotoMigrationRetry]=useState(0);
  const [employeePhotoUrlRetry,setEmployeePhotoUrlRetry]=useState(0);
  const employeePhotoMigrationAttemptedRef=useRef(new Set<string>());
  const activeInventoryUserIdRef=useRef<string|null>(null);
  const employeeImportRef=useRef<HTMLInputElement>(null);
  const uploadEmployeePhoto=useCallback(async(file:File,employeeId:number):Promise<string>=>{
    if(!supabase||!user)throw new Error("Sign in before uploading employee photos.");
    const compressedPhoto=await compressEmployeePhoto(file);
    const storagePath=`${user.id}/${employeeId}-${crypto.randomUUID()}.jpg`;
    const {error}=await supabase.storage.from(EMPLOYEE_PHOTO_BUCKET).upload(storagePath,compressedPhoto,{
      cacheControl:"3600",
      contentType:"image/jpeg",
      upsert:false
    });
    if(error)throw error;
    return storagePath;
  },[supabase,user]);
  const saveQueueRef=useRef<Promise<void>>(Promise.resolve());
  const latestSaveRequestRef=useRef(0);
  const [editingPeripheral,setEditingPeripheral]=useState<{kind:"Headset"|"Camera"|"Mouse"|"Keyboard";record:PeripheralRecord}|null>(null);
  const [headsets,setHeadsets]=useState<PeripheralRecord[]>([]);
  const [cameras,setCameras]=useState<PeripheralRecord[]>([]);
  const [mice,setMice]=useState<PeripheralRecord[]>([]);
  const [keyboards,setKeyboards]=useState<PeripheralRecord[]>([]);
  const [peripheralModal,setPeripheralModal]=useState<"Headset"|"Camera"|"Mouse"|"Keyboard"|null>(null);
  const equipmentImportRef=useRef<HTMLInputElement>(null);
  const [stationSearch,setStationSearch]=useState("");
  const [inventoryStationSearch,setInventoryStationSearch]=useState("");
  const [inventoryFloorFilter,setInventoryFloorFilter]=useState("All Floors");
  const isAdmin=userRole==="admin";

  function applyInventorySnapshot(snapshot:InventorySnapshot) {
    setItems(snapshot.items);
    setStationsByFloor(snapshot.stationsByFloor);
    setStationEquipment(snapshot.stationEquipment);
    setCpus(snapshot.cpus);
    setSuppliers(snapshot.suppliers);
    setStationCpuAssignments(snapshot.stationCpuAssignments);
    setMonitors(snapshot.monitors);
    setStationMonitorAssignments(snapshot.stationMonitorAssignments);
    setStationEmployeeAssignments(snapshot.stationEmployeeAssignments);
    setStationPeripheralAssignments(snapshot.stationPeripheralAssignments);
    setBrands(snapshot.brands);
    setEmployees(snapshot.employees);
    setHeadsets(snapshot.headsets);
    setCameras(snapshot.cameras);
    setMice(snapshot.mice);
    setKeyboards(snapshot.keyboards);
    setActivityLog(snapshot.activities);
  }

  useEffect(()=>{
    if(!supabase||user||authLoading)return;

    const intervalId=window.setInterval(()=>{
      setAuthShowcaseIndex(index=>(index+1)%authShowcasePhotos.length);
    },6000);

    return ()=>window.clearInterval(intervalId);
  },[authLoading,supabase,user]);

  useEffect(()=>{
    if(!supabase)return;

    let active=true;
    const {data:{subscription}}=supabase.auth.onAuthStateChange((_event,session)=>{
      if(!active)return;
      setUser(session?.user??null);
      setUserRole(null);
      setUserProfiles([]);
      setUserRoleDrafts({});
      setHydrated(false);
      setCloudLoadError("");
      setCloudSaveError("");
      setDatabaseSetupRequired(false);
      setStorageError(null);
    });

    void supabase.auth.getSession().then(({data,error})=>{
      if(!active)return;
      if(error){
        setAuthError(getErrorMessage(error,"Could not check your Supabase sign-in session."));
      }else{
        setUser(data.session?.user??null);
        setAuthError("");
      }
      setAuthLoading(false);
    }).catch(error=>{
      if(!active)return;
      setAuthError(getErrorMessage(error,"Could not check your Supabase sign-in session."));
      setAuthLoading(false);
    });

    return ()=>{
      active=false;
      subscription.unsubscribe();
    };
  },[supabase]);

  useEffect(()=>{
    if(!supabase||!user)return;

    let active=true;

    const loadInventory=async()=>{
      const {data:profile,error:profileError}=await supabase.from("user_profiles").select("role").eq("id",user.id).maybeSingle();
      if(profileError)throw profileError;
      if(!profile)throw new Error("Your account profile is missing. Run supabase/shared-roles-inventory.sql in the Supabase SQL Editor.");
      if(profile.role!=="admin"&&profile.role!=="user")throw new Error("Your account has an unsupported role. Ask an Admin to review its profile.");

      const {data,error}=await supabase.from("shared_inventory_state").select("snapshot").eq("id",1).single();
      if(error)throw error;
      const snapshot=normalizeInventorySnapshot(data.snapshot);

      if(active){
        applyInventorySnapshot(snapshot);
        setUserRole(profile.role);
        setInventoryReadyForUserId(user.id);
        setCloudLoadError("");
        setHydrated(true);
      }
    };

    void loadInventory().catch(error=>{
      if(!active)return;
      console.error("Could not load inventory from Supabase",error);
      const code=error&&typeof error==="object"&&"code" in error?error.code:"";
      const missingTable=code==="PGRST205"||code==="42P01";
      setDatabaseSetupRequired(missingTable);
      setCloudLoadError(missingTable
        ?"The shared inventory and role tables are not set up yet. Run supabase/schema.sql (if needed) and supabase/shared-roles-inventory.sql in the Supabase SQL Editor."
        :getErrorMessage(error,"Could not load your inventory from Supabase."));
      setHydrated(false);
    });

    return ()=>{active=false;};
  },[supabase,user,loadRetry]);

  useEffect(()=>{
    if(!supabase||!isAdmin||activePage!=="User management")return;
    let active=true;
    void (async()=>{
      try{
        const {data,error}=await supabase.from("user_profiles").select("id,email,role,created_at").order("created_at",{ascending:true});
        if(!active)return;
        if(error)throw error;
        const profiles=(data??[]).filter((profile):profile is UserProfile=>profile.role==="admin"||profile.role==="user");
        setUserProfiles(profiles);
        setUserRoleDrafts({});
        setUserManagementLoading(false);
      }catch(error){
        if(!active)return;
        console.error("Could not load user profiles from Supabase",error);
        setUserManagementError(getErrorMessage(error,"Could not load account roles."));
        setUserManagementLoading(false);
      }
    })();
    return ()=>{active=false;};
  },[supabase,isAdmin,activePage]);

  const localStorageValues=useMemo(()=>[
    ["inventory-items",items],
    ["stations-by-floor",stationsByFloor],
    ["station-equipment",stationEquipment],
    ["cpu-records",cpus],
    ["supplier-records",suppliers],
    ["station-cpu-assignments",stationCpuAssignments],
    ["monitor-records",monitors],
    ["station-monitor-assignments",stationMonitorAssignments],
    ["station-employee-assignments",stationEmployeeAssignments],
    ["station-peripheral-assignments",stationPeripheralAssignments],
    ["brand-records",brands],
    ["headset-records",headsets],
    ["camera-records",cameras],
    ["mouse-records",mice],
    ["keyboard-records",keyboards],
    ["activity-log",activityLog]
  ] as const,[items,stationsByFloor,stationEquipment,cpus,suppliers,stationCpuAssignments,monitors,stationMonitorAssignments,stationEmployeeAssignments,stationPeripheralAssignments,brands,headsets,cameras,mice,keyboards,activityLog]);

  const inventorySnapshot=useMemo<InventorySnapshot>(()=>({
    items,stationsByFloor,stationEquipment,cpus,suppliers,stationCpuAssignments,monitors,
    stationMonitorAssignments,stationEmployeeAssignments,stationPeripheralAssignments,
    brands,employees,headsets,cameras,mice,keyboards,activities:activityLog
  }),[items,stationsByFloor,stationEquipment,cpus,suppliers,stationCpuAssignments,monitors,stationMonitorAssignments,stationEmployeeAssignments,stationPeripheralAssignments,brands,employees,headsets,cameras,mice,keyboards,activityLog]);

  useEffect(()=>{
    if(!hydrated||storageError)return;
    let errorTimeout:number|undefined;
    try{
      for(const [key,value] of localStorageValues){
        localStorage.setItem(key,JSON.stringify(value));
      }
    }catch(error){
      console.error("Could not save inventory to browser storage",error);
      const message=getErrorMessage(error,"Could not save inventory in this browser.");
      errorTimeout=window.setTimeout(()=>setStorageError({stage:"save",message}),0);
    }
    return ()=>{if(errorTimeout!==undefined)window.clearTimeout(errorTimeout);};
  },[hydrated,storageError,localStorageValues]);

  useEffect(()=>{
    if(!supabase||!user||!hydrated||inventoryReadyForUserId!==user.id)return;
    const requestId=++latestSaveRequestRef.current;
    const timeout=window.setTimeout(()=>{
      saveQueueRef.current=saveQueueRef.current.catch(()=>undefined).then(async()=>{
        const {data,error}=await supabase.from("shared_inventory_state").update({
          snapshot:inventorySnapshot,
          updated_at:new Date().toISOString()
        }).eq("id",1).select("id").single();
        if(error)throw error;
        if(!data)throw new Error("The shared inventory row was not updated.");
        if(inventorySnapshot.employees.every(employee=>!employee.photo||isStoredEmployeePhoto(employee.photo))){
          try{
            localStorage.removeItem("employee-records");
            setEmployeeStorageCleanupError("");
          }catch(cleanupError){
            console.error("Could not clear obsolete employee browser storage",cleanupError);
            setEmployeeStorageCleanupError(getErrorMessage(cleanupError,"Could not clear the old employee browser-storage copy."));
          }
        }
        if(latestSaveRequestRef.current===requestId)setCloudSaveError("");
      }).catch(error=>{
        console.error("Could not save inventory to Supabase",error);
        if(latestSaveRequestRef.current===requestId){
          setCloudSaveError(getErrorMessage(error,"Could not save your inventory to Supabase."));
        }
      });
    },700);
    return ()=>window.clearTimeout(timeout);
  },[supabase,user,hydrated,inventoryReadyForUserId,inventorySnapshot,saveRetry]);

  useEffect(()=>{
    if(!supabase||!user||!hydrated)return;
    let active=true;
    const refreshEmployeePhotoUrls=async()=>{
      const paths=[...new Set(employees.map(employee=>employee.photo).filter(isStoredEmployeePhoto))];
      if(!paths.length){
        if(active){
          setEmployeePhotoUrls({});
          setEmployeePhotoUrlError("");
        }
        return;
      }
      try{
        const {data,error}=await supabase.storage.from(EMPLOYEE_PHOTO_BUCKET).createSignedUrls(paths,EMPLOYEE_PHOTO_URL_TTL_SECONDS);
        if(error)throw error;
        const urls:Record<string,string>={};
        const failures=(data??[]).filter(photo=>photo.error||!photo.path||!photo.signedUrl);
        (data??[]).forEach(photo=>{
          if(photo.path&&photo.signedUrl&&!photo.error)urls[photo.path]=photo.signedUrl;
        });
        if(!active)return;
        setEmployeePhotoUrls(urls);
          setEmployeePhotoUrlError(failures.length
            ?`${failures.length} employee photo${failures.length===1?" could not":"s could not"} be loaded. ${failures[0].error??"Check the employee-photos Storage setup and access policies."}`
          :"");
      }catch(error){
        if(!active)return;
        console.error("Could not create employee photo links",error);
        setEmployeePhotoUrlError(getErrorMessage(error,"Could not load employee photos from Supabase Storage."));
      }
    };
    void refreshEmployeePhotoUrls();
    const intervalId=window.setInterval(()=>void refreshEmployeePhotoUrls(),EMPLOYEE_PHOTO_URL_REFRESH_MS);
    return ()=>{
      active=false;
      window.clearInterval(intervalId);
    };
  },[supabase,user,hydrated,employees,employeePhotoUrlRetry]);

  useEffect(()=>{
    activeInventoryUserIdRef.current=user?.id??null;
  },[user]);

  useEffect(()=>{
    if(!supabase||!user||!hydrated||inventoryReadyForUserId!==user.id)return;
    const pending=employees.filter(employee=>isLegacyEmployeePhoto(employee.photo)&&!employeePhotoMigrationAttemptedRef.current.has(`${user.id}:${employee.id}`));
    if(!pending.length)return;
    const attemptedKeys=pending.map(employee=>`${user.id}:${employee.id}`);
    attemptedKeys.forEach(key=>employeePhotoMigrationAttemptedRef.current.add(key));
    void (async()=>{
      const replacements=new Map<number,{sourcePhoto:string;storagePath:string}>();
      const failures:string[]=[];
      for(const employee of pending){
        try{
          const storagePath=await uploadEmployeePhoto(employeePhotoDataUrlToFile(employee.photo),employee.id);
          replacements.set(employee.id,{sourcePhoto:employee.photo,storagePath});
        }catch(error){
          failures.push(`${employee.firstName} ${employee.lastName}: ${getErrorMessage(error,"Photo upload failed.")}`);
        }
      }
      if(activeInventoryUserIdRef.current!==user.id)return;
      if(replacements.size){
        setEmployees(current=>current.map(employee=>{
          const replacement=replacements.get(employee.id);
          return replacement&&employee.photo===replacement.sourcePhoto?{...employee,photo:replacement.storagePath}:employee;
        }));
      }
      if(failures.length){
        console.error("Could not migrate all employee photos",failures);
        setEmployeePhotoUploadError(`Could not migrate ${failures.length} existing employee photo${failures.length===1?"":"s"}. ${failures[0]} Check the employee-photos Storage setup and retry.`);
      }else{
        setEmployeePhotoUploadError("");
      }
    })();
  },[supabase,user,hydrated,inventoryReadyForUserId,employees,employeePhotoMigrationRetry,uploadEmployeePhoto]);

  function retryLocalStorage() {
    if(storageError?.stage==="load"){
      setHydrated(false);
      setStorageError(null);
      setLoadRetry(value=>value+1);
    }else if(storageError?.stage==="save"){
      setStorageError(null);
    }
  }

  function retryEmployeePhotoMigration() {
    if(user){
      employees.filter(employee=>isLegacyEmployeePhoto(employee.photo)).forEach(employee=>{
        employeePhotoMigrationAttemptedRef.current.delete(`${user.id}:${employee.id}`);
      });
    }
    setEmployeePhotoUploadError("");
    setEmployeePhotoMigrationRetry(value=>value+1);
  }

  function retryEmployeePhotoUrls() {
    setEmployeePhotoUrlRetry(value=>value+1);
  }

  function retryEmployeeStorageCleanup() {
    try{
      localStorage.removeItem("employee-records");
      setEmployeeStorageCleanupError("");
    }catch(error){
      console.error("Could not clear obsolete employee browser storage",error);
      setEmployeeStorageCleanupError(getErrorMessage(error,"Could not clear the old employee browser-storage copy."));
    }
  }

  function retryCloudLoad() {
    setCloudLoadError("");
    setDatabaseSetupRequired(false);
    setHydrated(false);
    setLoadRetry(value=>value+1);
  }
  function retryCloudSave() {
    setCloudSaveError("");
    setSaveRetry(value=>value+1);
  }
  function requireAdminAction(action:string) {
    if(isAdmin)return true;
    window.alert(`Only Admin accounts can ${action}.`);
    return false;
  }
  async function saveUserRole(profile:UserProfile,role:InventoryRole) {
    if(!supabase||!isAdmin||role===profile.role||profile.id===user?.id)return;
    setRoleChangeBusyUserId(profile.id);
    setUserManagementError("");
    try{
      const {error}=await supabase.rpc("manage_inventory_user_role",{
        target_user_id:profile.id,
        requested_role:role
      });
      if(error)throw error;
      setUserProfiles(current=>current.map(currentProfile=>currentProfile.id===profile.id?{...currentProfile,role}:currentProfile));
      setUserRoleDrafts(current=>({...current,[profile.id]:role}));
      recordActivity("Edited","Account role",`${profile.email||`Account ${profile.id.slice(0,8)}`} · ${profile.role} → ${role}`);
    }catch(error){
      console.error("Could not update account role",error);
      setUserManagementError(getErrorMessage(error,"Could not update the account role."));
    }finally{
      setRoleChangeBusyUserId(null);
    }
  }
  async function handleAuthSubmit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!supabase)return;
    const form=new FormData(event.currentTarget);
    const email=String(form.get("email")||"").trim();
    const password=String(form.get("password")||"");
    setAuthBusy(true);
    setAuthError("");
    setAuthMessage("");
    try{
      if(authMode==="signUp"){
        const {data,error}=await supabase.auth.signUp({email,password});
        if(error)throw error;
        if(data.session){
          setAuthMessage("Your account is ready. Loading your inventory…");
        }else{
          setAuthMode("signIn");
          setAuthMessage("Check your email to confirm your account, then sign in.");
        }
      }else{
        const {error}=await supabase.auth.signInWithPassword({email,password});
        if(error)throw error;
      }
    }catch(error){
      setAuthError(getErrorMessage(error,"Could not sign in to Supabase."));
    }finally{
      setAuthBusy(false);
    }
  }
  function handleSignOut() {
    if(!supabase)return;
    setAuthError("");
    setSignOutConfirmOpen(true);
  }
  async function confirmSignOut() {
    if(!supabase)return;
    setAuthBusy(true);
    setAuthError("");
    try{
      const {error}=await supabase.auth.signOut();
      if(error)throw error;
      setSignOutConfirmOpen(false);
    }catch(error){
      setAuthError(getErrorMessage(error,"Could not sign out."));
    }finally{
      setAuthBusy(false);
    }
  }
  function recordActivities(entries:Omit<ActivityRecord,"id"|"timestamp">[]) {
    if(!entries.length)return;
    const now=getCurrentTime();
    const timestamp=new Date(now).toISOString();
    const actor=user?.email||(user?`Account ${user.id.slice(0,8)}`:undefined);
    const records=entries.map((entry,index)=>({
      ...entry,
      actor,
      id:`${now}-${index}-${Math.random().toString(36).slice(2,8)}`,
      timestamp
    }));
    setActivityLog(current=>[...records,...current]);
  }
  function recordActivity(action:ActivityAction,entity:string,label:string) {
    recordActivities([{action,entity,label}]);
  }
  const filtered=useMemo(()=>items.filter(item=>`${item.name} ${item.sku}`.toLowerCase().includes(search.toLowerCase())&&(category==="All station numbers"||item.category===category)),[items,search,category]);
  const value=items.reduce((sum,item)=>sum+item.quantity*item.price,0);
  const lowCount=items.filter(item=>item.status==="Low Stock").length;
  const signOutConfirmation=signOutConfirmOpen&&<div className="modal-backdrop" onMouseDown={event=>event.target===event.currentTarget&&!authBusy&&setSignOutConfirmOpen(false)}>
    <section className="modal sign-out-confirmation" role="dialog" aria-modal="true" aria-labelledby="sign-out-confirm-title">
      <div className="modal-heading"><div><p className="eyebrow">Sign out</p><h2 id="sign-out-confirm-title">Are you sure you want to log out?</h2></div><button type="button" onClick={()=>{setSignOutConfirmOpen(false);setAuthError("");}} disabled={authBusy} aria-label="Close sign out confirmation">×</button></div>
      <p>Your account will be signed out of Own It Inventory.</p>
      {authError&&<p className="auth-error" role="alert">{authError}</p>}
      <div className="modal-actions"><button type="button" onClick={()=>{setSignOutConfirmOpen(false);setAuthError("");}} disabled={authBusy}>Cancel</button><button type="button" className="add-button" onClick={confirmSignOut} disabled={authBusy}>{authBusy?"Signing out…":"Log out"}</button></div>
    </section>
  </div>;

  function addItem(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const quantity=Number(form.get("quantity"));
    const item:Item={id:getCurrentTime(),name:String(form.get("name")),sku:String(form.get("sku")),category:String(form.get("category")),stations:String(form.get("stations")),quantity,price:Number(form.get("price")),status:quantity===0?"Out of Stock":quantity<10?"Low Stock":"In Stock"};
    setItems(current=>[item,...current]);
    recordActivity("Added","Inventory item",`${item.name} (${item.sku})`);
    setModalOpen(false);
  }

  function addStation(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name=stationName.trim();
    if(!name)return;
    const alreadyExists=stationsByFloor[selectedFloor].some(station=>station===name);
    setStationsByFloor(current=>({
      ...current,
      [selectedFloor]:current[selectedFloor].some(station=>station===name)
        ?current[selectedFloor]
        :[...current[selectedFloor],name]
    }));
    if(!alreadyExists)recordActivity("Added","Station",`${selectedFloor} · ${name}`);
    setStationName("");
    setStationFormOpen(false);
  }

  function deleteStation(name:string,floor=selectedFloor) {
    if(!requireAdminAction("delete inventory"))return;
    const key=`${floor}:${name}`;
    recordActivity("Deleted","Station",`${floor} · ${name}`);
    setStationsByFloor(current=>({
      ...current,
      [floor]:current[floor].filter(station=>station!==name)
    }));
    setStationEquipment(current=>{
      const next={...current};
      delete next[key];
      return next;
    });
    setStationCpuAssignments(current=>{
      const next={...current};
      delete next[key];
      return next;
    });
    setStationMonitorAssignments(current=>{
      const next={...current};
      delete next[key];
      return next;
    });
    setStationEmployeeAssignments(current=>{
      const next={...current};
      delete next[key];
      return next;
    });
    setStationPeripheralAssignments(current=>{
      const next={...current};
      delete next[key];
      return next;
    });
    setSelectedStation(current=>floor===selectedFloor&&current===name?null:current);
  }

  function stationKey(name:string) {
    return `${selectedFloor}:${name}`;
  }

  function getStationQrPayload(floor:string,name:string) {
    const key=`${floor}:${name}`;
    const cpuNumber=stationCpuAssignments[key]||"";
    const monitorAssignments=stationMonitorAssignments[key]||{monitor1:"",monitor2:""};
    const peripheralAssignments=stationPeripheralAssignments[key]||{headset:"",camera:"",mouse:"",keyboard:""};
    const equipment={...emptyEquipment,...stationEquipment[key]};
    return JSON.stringify({
      floor,
      station:name,
      employee:stationEmployeeAssignments[key]||"Unassigned",
      cpu:stationQrAssetDetails(cpus.find(record=>record.number===cpuNumber),cpuNumber),
      monitors:{
        monitor1:stationQrAssetDetails(monitors.find(record=>record.number===monitorAssignments.monitor1),monitorAssignments.monitor1),
        monitor2:stationQrAssetDetails(monitors.find(record=>record.number===monitorAssignments.monitor2),monitorAssignments.monitor2)
      },
      peripherals:{
        headset:stationQrAssetDetails(headsets.find(record=>record.number===peripheralAssignments.headset),peripheralAssignments.headset),
        camera:stationQrAssetDetails(cameras.find(record=>record.number===peripheralAssignments.camera),peripheralAssignments.camera),
        mouse:stationQrAssetDetails(mice.find(record=>record.number===peripheralAssignments.mouse),peripheralAssignments.mouse),
        keyboard:stationQrAssetDetails(keyboards.find(record=>record.number===peripheralAssignments.keyboard),peripheralAssignments.keyboard)
      },
      equipmentQuantities:equipment,
      totalItems:Object.values(equipment).reduce((total,quantity)=>total+quantity,0)
    },null,2);
  }

  function updateEquipment(field:keyof StationEquipment,value:string) {
    if(!selectedStation)return;
    const quantity=Math.max(0,Number(value)||0);
    setStationEquipment(current=>({
      ...current,
      [stationKey(selectedStation)]:{
        ...(current[stationKey(selectedStation)]||emptyEquipment),
        [field]:quantity
      }
    }));
  }

  function updateStationCpu(value:string) {
    if(!selectedStation)return;
    setStationCpuAssignments(current=>({...current,[stationKey(selectedStation)]:value}));
    recordActivity("Edited","Station equipment",`${selectedFloor} · ${selectedStation} · CPU assignment`);
    setStationEquipment(current=>({
      ...current,
      [stationKey(selectedStation)]:{
        ...(current[stationKey(selectedStation)]||emptyEquipment),
        cpu:value?1:0
      }
    }));
  }

  function availableCpus(currentStationName?:string) {
    const assigned=Object.entries(stationCpuAssignments)
      .filter(([key])=>!currentStationName || key!==stationKey(currentStationName))
      .map(([,cpu])=>cpu);
    const currentValue=currentStationName?stationCpuAssignments[stationKey(currentStationName)]:undefined;
    return cpus.filter(cpu=>cpu.number===currentValue||!assigned.includes(cpu.number));
  }

  function editStation(name:string,floor=selectedFloor) {
    setStationEditChoice({name,floor});
  }

  function editStationNumber() {
    if(!stationEditChoice)return;
    setSelectedFloor(stationEditChoice.floor);
    setEditingStation(stationEditChoice.name);
    setStationEditChoice(null);
  }

  function editStationDetails() {
    if(!stationEditChoice)return;
    setSelectedFloor(stationEditChoice.floor);
    setSelectedStation(stationEditChoice.name);
    setStationDetailsModalOpen(true);
    setStationDetailsViewOpen(false);
    setStationEditChoice(null);
  }

  function closeStationDetails() {
    setSelectedStation(null);
    setStationDetailsModalOpen(false);
    setStationDetailsViewOpen(false);
  }

  function saveStationName(nextName:string) {
    const name=editingStation;
    if(!name||!nextName.trim())return;
    const cleanName=nextName.trim();
    if(cleanName===name)return;
    recordActivity("Edited","Station",`${selectedFloor} · ${name} → ${cleanName}`);
    setStationsByFloor(current=>({
      ...current,
      [selectedFloor]:current[selectedFloor].map(station=>station===name?cleanName:station)
    }));
    setStationEquipment(current=>{
      const oldKey=stationKey(name),nextKey=`${selectedFloor}:${cleanName}`;
      const next={...current};
      if(next[oldKey]){next[nextKey]=next[oldKey];delete next[oldKey];}
      return next;
    });
    setStationCpuAssignments(current=>{
      const oldKey=stationKey(name),nextKey=`${selectedFloor}:${cleanName}`;
      const next={...current};
      if(next[oldKey]){next[nextKey]=next[oldKey];delete next[oldKey];}
      return next;
    });
    setStationMonitorAssignments(current=>{
      const oldKey=stationKey(name),nextKey=`${selectedFloor}:${cleanName}`;
      const next={...current};
      if(next[oldKey]){next[nextKey]=next[oldKey];delete next[oldKey];}
      return next;
    });
    setStationEmployeeAssignments(current=>{
      const oldKey=stationKey(name),nextKey=`${selectedFloor}:${cleanName}`;
      const next={...current};
      if(next[oldKey]){next[nextKey]=next[oldKey];delete next[oldKey];}
      return next;
    });
    setStationPeripheralAssignments(current=>{
      const oldKey=stationKey(name),nextKey=`${selectedFloor}:${cleanName}`;
      const next={...current};
      if(next[oldKey]){next[nextKey]=next[oldKey];delete next[oldKey];}
      return next;
    });
    setSelectedStation(current=>current===name?cleanName:current);
    setEditingStation(null);
  }

  function availableMonitors(slot:"monitor1"|"monitor2",currentStationName?:string) {
    const assigned=Object.entries(stationMonitorAssignments)
      .filter(([key])=>!currentStationName||key!==stationKey(currentStationName))
      .flatMap(([key,assignment])=>{
        return [assignment.monitor1,assignment.monitor2];
      })
      .filter(Boolean);
    const currentAssignment=currentStationName?stationMonitorAssignments[stationKey(currentStationName)]:undefined;
    if(currentAssignment)assigned.push(currentAssignment[slot==="monitor1"?"monitor2":"monitor1"]);
    const currentValue=currentAssignment?.[slot];
    return monitors.filter(monitor=>monitor.number===currentValue||!assigned.includes(monitor.number));
  }

  function updateStationMonitor(slot:"monitor1"|"monitor2",value:string) {
    if(!selectedStation)return;
    setStationMonitorAssignments(current=>{
      const previous=current[stationKey(selectedStation)]||{monitor1:"",monitor2:""};
      return {...current,[stationKey(selectedStation)]:{...previous,[slot]:value}};
    });
    setStationEquipment(current=>{
      const previous=current[stationKey(selectedStation)]||emptyEquipment;
      return {...current,[stationKey(selectedStation)]:{...previous,[slot]:value?1:0}};
    });
    recordActivity("Edited","Station equipment",`${selectedFloor} · ${selectedStation} · ${slot==="monitor1"?"Monitor 1":"Monitor 2"} assignment`);
  }

  function updateStationPeripheral(field:"headset"|"camera"|"mouse"|"keyboard",value:string) {
    if(!selectedStation)return;
    setStationPeripheralAssignments(current=>{
      const previous=current[stationKey(selectedStation)]||{headset:"",camera:"",mouse:"",keyboard:""};
      return {...current,[stationKey(selectedStation)]:{...previous,[field]:value}};
    });
    setStationEquipment(current=>{
      const previous=current[stationKey(selectedStation)]||emptyEquipment;
      return {...current,[stationKey(selectedStation)]:{...previous,[field]:value?1:0}};
    });
    recordActivity("Edited","Station equipment",`${selectedFloor} · ${selectedStation} · ${field} assignment`);
  }

  function availablePeripherals(field:"headset"|"camera"|"mouse"|"keyboard",currentStationName?:string) {
    const assigned=Object.entries(stationPeripheralAssignments)
      .filter(([key])=>!currentStationName||key!==stationKey(currentStationName))
      .map(([,assignment])=>assignment[field])
      .filter(Boolean);
    const records=field==="headset"?headsets:field==="camera"?cameras:field==="mouse"?mice:keyboards;
    const currentValue=currentStationName?stationPeripheralAssignments[stationKey(currentStationName)]?.[field]:undefined;
    return records.filter(record=>record.number===currentValue||!assigned.includes(record.number));
  }

  function availableEmployees(currentStationName?:string) {
    const assigned=Object.entries(stationEmployeeAssignments)
      .filter(([key])=>!currentStationName||key!==stationKey(currentStationName))
      .map(([,employee])=>employee)
      .filter(Boolean);
    const currentValue=currentStationName?stationEmployeeAssignments[stationKey(currentStationName)]:undefined;
    return employees.filter(employee=>{
      const name=`${employee.firstName} ${employee.lastName}`;
      return name===currentValue||!assigned.includes(name);
    });
  }

  function updateStationEmployee(value:string) {
    if(!selectedStation)return;
    setStationEmployeeAssignments(current=>({...current,[stationKey(selectedStation)]:value}));
    recordActivity("Edited","Station",`${selectedFloor} · ${selectedStation} · employee assignment`);
  }

  function deleteEmployee(employee:EmployeeRecord) {
    if(!requireAdminAction("delete inventory"))return;
    const name=`${employee.firstName} ${employee.lastName}`;
    setEmployees(current=>current.filter(record=>record!==employee));
    recordActivity("Deleted","Employee",name);
    setStationEmployeeAssignments(current=>{
      const next={...current};
      Object.entries(next).forEach(([key,assignedName])=>{
        if(assignedName===name)delete next[key];
      });
      return next;
    });
  }

  function deleteCpu(cpu:CpuRecord) {
    if(!requireAdminAction("delete inventory"))return;
    setCpus(current=>current.filter(record=>record.id!==cpu.id));
    recordActivity("Deleted","CPU",cpu.number);
    setStationCpuAssignments(current=>{
      const next={...current};
      Object.entries(next).forEach(([key,assignedNumber])=>{
        if(assignedNumber===cpu.number)delete next[key];
      });
      return next;
    });
    setStationEquipment(current=>{
      const next={...current};
      Object.entries(stationCpuAssignments).forEach(([key,assignedNumber])=>{
        if(assignedNumber===cpu.number&&next[key])next[key]={...next[key],cpu:0};
      });
      return next;
    });
  }

  function deleteMonitor(monitor:MonitorRecord) {
    if(!requireAdminAction("delete inventory"))return;
    setMonitors(current=>current.filter(record=>record.id!==monitor.id));
    recordActivity("Deleted","Monitor",monitor.number);
    setStationMonitorAssignments(current=>{
      const next={...current};
      Object.entries(next).forEach(([key,assignment])=>{
        const updated={
          monitor1:assignment.monitor1===monitor.number?"":assignment.monitor1,
          monitor2:assignment.monitor2===monitor.number?"":assignment.monitor2
        };
        if(updated.monitor1||updated.monitor2)next[key]=updated;
        else delete next[key];
      });
      return next;
    });
    setStationEquipment(current=>{
      const next={...current};
      Object.entries(stationMonitorAssignments).forEach(([key,assignment])=>{
        if(!next[key])return;
        next[key]={
          ...next[key],
          monitor1:assignment.monitor1===monitor.number?0:next[key].monitor1,
          monitor2:assignment.monitor2===monitor.number?0:next[key].monitor2
        };
      });
      return next;
    });
  }

  function deletePeripheral(kind:"Headset"|"Camera"|"Mouse"|"Keyboard",record:PeripheralRecord) {
    if(!requireAdminAction("delete inventory"))return;
    if(kind==="Headset")setHeadsets(current=>current.filter(item=>item.id!==record.id));
    if(kind==="Camera")setCameras(current=>current.filter(item=>item.id!==record.id));
    if(kind==="Mouse")setMice(current=>current.filter(item=>item.id!==record.id));
    if(kind==="Keyboard")setKeyboards(current=>current.filter(item=>item.id!==record.id));
    recordActivity("Deleted",kind,record.number);

    const field=({Headset:"headset",Camera:"camera",Mouse:"mouse",Keyboard:"keyboard"} as const)[kind];
    setStationPeripheralAssignments(current=>{
      const next={...current};
      Object.entries(next).forEach(([key,assignment])=>{
        const updated={...assignment,[field]:assignment[field]===record.number?"":assignment[field]};
        if(updated.headset||updated.camera||updated.mouse||updated.keyboard)next[key]=updated;
        else delete next[key];
      });
      return next;
    });
    setStationEquipment(current=>{
      const next={...current};
      Object.entries(stationPeripheralAssignments).forEach(([key,assignment])=>{
        if(assignment[field]===record.number&&next[key])next[key]={...next[key],[field]:0};
      });
      return next;
    });
  }

  function addCpu(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const cpu:CpuRecord={
      id:getCurrentTime(),
      number:String(form.get("cpuNumber")),
      brand:String(form.get("brand")),
      price:Number(form.get("price")),
      purchaseDate:String(form.get("purchaseDate")),
      supplier:String(form.get("supplier"))
    };
    setCpus(current=>[cpu,...current]);
    recordActivity("Added","CPU",cpu.number);
    event.currentTarget.reset();
    setCpuModalOpen(false);
  }

  function addSupplier(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const supplier:SupplierRecord={
      id:getCurrentTime(),
      name:String(form.get("supplierName")),
      contact:String(form.get("contact")),
      email:String(form.get("email")),
      phone:String(form.get("phone")),
      address:String(form.get("address"))
    };
    setSuppliers(current=>[supplier,...current]);
    recordActivity("Added","Supplier",supplier.name);
    event.currentTarget.reset();
    setSupplierModalOpen(false);
  }

  function addBrand(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const name=String(form.get("brandName")).trim();
    if(!name)return;
    const alreadyExists=brands.some(brand=>brand.name.toLowerCase()===name.toLowerCase());
    setBrands(current=>current.some(brand=>brand.name.toLowerCase()===name.toLowerCase())
      ?current
      :[{id:getCurrentTime(),name},...current]);
    if(!alreadyExists)recordActivity("Added","Brand",name);
    event.currentTarget.reset();
    setBrandModalOpen(false);
  }

  function downloadCsv(filename:string,csvRows:string[][]) {
    const csv=csvRows
      .map(row=>row.map(value=>`"${value.replace(/"/g,'""')}"`).join(","))
      .join("\r\n");
    const blob=new Blob([`\uFEFF${csv}`],{type:"text/csv;charset=utf-8"});
    const url=URL.createObjectURL(blob);
    const link=document.createElement("a");
    link.href=url;
    link.download=`${filename}-${new Date().toISOString().slice(0,10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(()=>URL.revokeObjectURL(url),1000);
  }

  function exportStations() {
    if(!requireAdminAction("export inventory"))return;
    downloadCsv("stations",[
      ["Floor","Station"],
      ...(["12 Floor","15 Floor"] as const).flatMap(floor=>stationsByFloor[floor].map(name=>[floor,name]))
    ]);
  }

  async function importStations(event:ChangeEvent<HTMLInputElement>) {
    const file=event.target.files?.[0];
    if(!file)return;
    if(!requireAdminAction("import CSV files")){
      event.target.value="";
      return;
    }
    try{
      const rows=parseCsvRows(await file.text());
      if(!rows.length)throw new Error("The selected CSV file is empty.");
      const headers=rows[0].map((header,index)=>(index===0?header.replace(/^\uFEFF/,""):header).trim().toLowerCase().replace(/[^a-z]/g,""));
      const floorIndex=headers.indexOf("floor");
      const stationIndex=headers.indexOf("station")>=0?headers.indexOf("station"):headers.indexOf("stationname");
      if(floorIndex<0||stationIndex<0)throw new Error("CSV must include Floor and Station columns.");

      const imported:Record<string,string[]>={"12 Floor":[],"15 Floor":[]};
      const floorsInFile:("12 Floor"|"15 Floor")[]=[];
      const existingNames=new Set(
        (["12 Floor","15 Floor"] as const).flatMap(floor=>stationsByFloor[floor].map(name=>`${floor}:${name}`.toLowerCase()))
      );
      let skippedDuplicates=0;
      for(let index=1;index<rows.length;index++){
        const row=rows[index];
        if(row.every(value=>!value.trim()))continue;
        const floorValue=row[floorIndex]?.trim().toLowerCase();
        const floor=floorValue==="12 floor"?"12 Floor":floorValue==="15 floor"?"15 Floor":null;
        const name=row[stationIndex]?.trim()||"";
        if(!floor)throw new Error(`Row ${index+1} must use “12 Floor” or “15 Floor”.`);
        if(!name)throw new Error(`Row ${index+1} must include a station name.`);
        if(!floorsInFile.includes(floor))floorsInFile.push(floor);
        const key=`${floor}:${name}`.toLowerCase();
        if(existingNames.has(key)){
          skippedDuplicates++;
          continue;
        }
        existingNames.add(key);
        imported[floor].push(name);
      }

      const importedCount=imported["12 Floor"].length+imported["15 Floor"].length;
      setStationsByFloor(current=>({
        ...current,
        "12 Floor":[...current["12 Floor"],...imported["12 Floor"]],
        "15 Floor":[...current["15 Floor"],...imported["15 Floor"]]
      }));
      if(floorsInFile.length){
        if(!floorsInFile.includes(selectedFloor as "12 Floor"|"15 Floor"))setSelectedFloor(floorsInFile[0]);
        setSelectedStation(null);
        setStationSearch("");
      }
      recordActivities((["12 Floor","15 Floor"] as const).flatMap(floor=>imported[floor].map(name=>({action:"Added" as const,entity:"Station",label:`${floor} · ${name}`}))));
      window.alert(`Imported ${importedCount} station${importedCount===1?"":"s"}.${skippedDuplicates?` Skipped ${skippedDuplicates} duplicate${skippedDuplicates===1?"":"s"}.`:""} Changes sync to Supabase automatically.`);
    }catch(error){
      window.alert(error instanceof Error?`Import failed: ${error.message}`:"Import failed due to an unknown error.");
    }finally{
      event.target.value="";
    }
  }

  function exportCpus() {
    if(!requireAdminAction("export inventory"))return;
    downloadCsv("cpus",[
      ["CPU Number","Brand","Price","Purchase Date","Supplier"],
      ...cpus.map(cpu=>[cpu.number,cpu.brand,String(cpu.price),cpu.purchaseDate,cpu.supplier])
    ]);
  }

  function exportEquipmentCsv(kind:CsvEquipmentKind) {
    if(!requireAdminAction("export inventory"))return;
    if(kind==="Monitor"){
      downloadCsv("monitors",[
        ["Monitor Number","Brand","Size","Price","Purchase Date","Supplier"],
        ...monitors.map(monitor=>[monitor.number,monitor.brand,monitor.size,String(monitor.price),monitor.purchaseDate,monitor.supplier])
      ]);
      return;
    }

    const records=kind==="Headset"?headsets:kind==="Camera"?cameras:kind==="Mouse"?mice:keyboards;
    const filename=kind==="Mouse"?"mice":`${kind.toLowerCase()}s`;
    downloadCsv(filename,[
      [`${kind} Number`,"Brand","Price","Purchase Date","Supplier"],
      ...records.map(record=>[record.number,record.brand,String(record.price),record.purchaseDate,record.supplier])
    ]);
  }

  async function importCpus(event:ChangeEvent<HTMLInputElement>) {
    const file=event.target.files?.[0];
    if(!file)return;
    if(!requireAdminAction("import CSV files")){
      event.target.value="";
      return;
    }
    try{
      const rows=parseCsvRows(await file.text());
      if(!rows.length)throw new Error("The selected CSV file is empty.");
      const headers=rows[0].map((header,index)=>(index===0?header.replace(/^\uFEFF/,""):header).trim().toLowerCase().replace(/[^a-z]/g,""));
      const numberIndex=headers.indexOf("cpunumber")>=0?headers.indexOf("cpunumber"):headers.indexOf("number");
      const brandIndex=headers.indexOf("brand");
      const priceIndex=headers.indexOf("price");
      const purchaseDateIndex=headers.indexOf("purchasedate")>=0?headers.indexOf("purchasedate"):headers.indexOf("dateofpurchase");
      const supplierIndex=headers.indexOf("supplier");
      if(numberIndex<0||brandIndex<0||priceIndex<0||purchaseDateIndex<0||supplierIndex<0){
        throw new Error("CSV must include CPU Number, Brand, Price, Purchase Date, and Supplier columns.");
      }

      const existingNumbers=new Set(cpus.map(cpu=>cpu.number.trim().toLowerCase()));
      const imported:CpuRecord[]=[];
      let skippedDuplicates=0;
      for(let index=1;index<rows.length;index++){
        const row=rows[index];
        if(row.every(value=>!value.trim()))continue;
        const number=row[numberIndex]?.trim()||"";
        const brand=row[brandIndex]?.trim()||"";
        const priceValue=row[priceIndex]?.trim()||"";
        const purchaseDate=row[purchaseDateIndex]?.trim()||"";
        const supplier=row[supplierIndex]?.trim()||"";
        if(!number||!brand||!priceValue||!purchaseDate||!supplier){
          throw new Error(`Row ${index+1} must include CPU Number, Brand, Price, Purchase Date, and Supplier.`);
        }
        const price=Number(priceValue);
        if(!Number.isFinite(price)||price<0)throw new Error(`Row ${index+1} has an invalid price.`);
        const key=number.toLowerCase();
        if(existingNumbers.has(key)){
          skippedDuplicates++;
          continue;
        }
        existingNumbers.add(key);
        imported.push({id:getCurrentTime()+imported.length,number,brand,price,purchaseDate,supplier});
      }
      setCpus(current=>[...imported,...current]);
      recordActivities(imported.map(cpu=>({action:"Added" as const,entity:"CPU",label:cpu.number})));
      window.alert(`Imported ${imported.length} CPU${imported.length===1?"":"s"}.${skippedDuplicates?` Skipped ${skippedDuplicates} duplicate${skippedDuplicates===1?"":"s"}.`:""} Changes sync to Supabase automatically.`);
    }catch(error){
      window.alert(error instanceof Error?`Import failed: ${error.message}`:"Import failed due to an unknown error.");
    }finally{
      event.target.value="";
    }
  }

  async function importEquipmentCsv(event:ChangeEvent<HTMLInputElement>,kind:CsvEquipmentKind) {
    const file=event.target.files?.[0];
    if(!file)return;
    if(!requireAdminAction("import CSV files")){
      event.target.value="";
      return;
    }
    try{
      const rows=parseCsvRows(await file.text());
      if(!rows.length)throw new Error("The selected CSV file is empty.");
      const headers=rows[0].map((header,index)=>(index===0?header.replace(/^\uFEFF/,""):header).trim().toLowerCase().replace(/[^a-z]/g,""));
      const numberHeader=`${kind.toLowerCase()}number`;
      const numberIndex=headers.indexOf(numberHeader)>=0?headers.indexOf(numberHeader):headers.indexOf("number");
      const brandIndex=headers.indexOf("brand");
      const priceIndex=headers.indexOf("price");
      const purchaseDateIndex=headers.indexOf("purchasedate")>=0?headers.indexOf("purchasedate"):headers.indexOf("dateofpurchase");
      const supplierIndex=headers.indexOf("supplier");
      const sizeIndex=headers.indexOf("size");
      if(numberIndex<0||brandIndex<0||priceIndex<0||purchaseDateIndex<0||supplierIndex<0||(kind==="Monitor"&&sizeIndex<0)){
        const requiredColumns=kind==="Monitor"?"Monitor Number, Brand, Size, Price, Purchase Date, and Supplier":"Number, Brand, Price, Purchase Date, and Supplier";
        throw new Error(`CSV must include ${requiredColumns} columns.`);
      }

      const existingRecords=kind==="Monitor"?monitors:kind==="Headset"?headsets:kind==="Camera"?cameras:kind==="Mouse"?mice:keyboards;
      const existingNumbers=new Set(existingRecords.map(record=>record.number.trim().toLowerCase()));
      const imported:CsvEquipmentRow[]=[];
      let skippedDuplicates=0;
      for(let index=1;index<rows.length;index++){
        const row=rows[index];
        if(row.every(value=>!value.trim()))continue;
        const number=row[numberIndex]?.trim()||"";
        const brand=row[brandIndex]?.trim()||"";
        const size=sizeIndex<0?"":row[sizeIndex]?.trim()||"";
        const priceValue=row[priceIndex]?.trim()||"";
        const purchaseDate=row[purchaseDateIndex]?.trim()||"";
        const supplier=row[supplierIndex]?.trim()||"";
        if(!number||!brand||!priceValue||!purchaseDate||!supplier||(kind==="Monitor"&&!size)){
          const requiredFields=kind==="Monitor"?"Monitor Number, Brand, Size, Price, Purchase Date, and Supplier":"Number, Brand, Price, Purchase Date, and Supplier";
          throw new Error(`Row ${index+1} must include ${requiredFields}.`);
        }
        const price=Number(priceValue);
        if(!Number.isFinite(price)||price<0)throw new Error(`Row ${index+1} has an invalid price.`);
        const key=number.toLowerCase();
        if(existingNumbers.has(key)){
          skippedDuplicates++;
          continue;
        }
        existingNumbers.add(key);
        imported.push({number,brand,size,price,purchaseDate,supplier});
      }

      const firstId=Math.max(getCurrentTime(),...existingRecords.map(record=>record.id+1));
      if(kind==="Monitor"){
        setMonitors(current=>[...imported.map((record,index)=>({...record,id:firstId+index})),...current]);
      }else{
        const importedPeripherals=imported.map((record,index)=>({
          id:firstId+index,
          number:record.number,
          brand:record.brand,
          price:record.price,
          purchaseDate:record.purchaseDate,
          supplier:record.supplier
        }));
        if(kind==="Headset")setHeadsets(current=>[...importedPeripherals,...current]);
        if(kind==="Camera")setCameras(current=>[...importedPeripherals,...current]);
        if(kind==="Mouse")setMice(current=>[...importedPeripherals,...current]);
        if(kind==="Keyboard")setKeyboards(current=>[...importedPeripherals,...current]);
      }
      recordActivities(imported.map(record=>({action:"Added" as const,entity:kind,label:record.number})));
      const noun=kind==="Mouse"?"mouse":kind.toLowerCase();
      const plural=kind==="Mouse"?"mice":`${kind.toLowerCase()}s`;
      window.alert(`Imported ${imported.length} ${imported.length===1?noun:plural}.${skippedDuplicates?` Skipped ${skippedDuplicates} duplicate${skippedDuplicates===1?"":"s"}.`:""} Changes sync to Supabase automatically.`);
    }catch(error){
      window.alert(error instanceof Error?`Import failed: ${error.message}`:"Import failed due to an unknown error.");
    }finally{
      event.target.value="";
    }
  }

  function exportEmployees() {
    if(!requireAdminAction("export inventory"))return;
    const csvRows=[
      ["First Name","Last Name","Photo"],
      ...employees.map(employee=>[employee.firstName,employee.lastName,employee.photo])
    ];
    const csv=csvRows
      .map(row=>row.map(value=>`"${value.replace(/"/g,'""')}"`).join(","))
      .join("\r\n");
    const blob=new Blob([`\uFEFF${csv}`],{type:"text/csv;charset=utf-8"});
    const url=URL.createObjectURL(blob);
    const link=document.createElement("a");
    link.href=url;
    link.download=`employees-${new Date().toISOString().slice(0,10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(()=>URL.revokeObjectURL(url),1000);
  }

  async function importEmployees(event:ChangeEvent<HTMLInputElement>) {
    const file=event.target.files?.[0];
    if(!file)return;
    if(!requireAdminAction("import CSV files")){
      event.target.value="";
      return;
    }
    try{
      const rows=parseCsvRows(await file.text());
      if(!rows.length)throw new Error("The selected CSV file is empty.");
      const headers=rows[0].map((header,index)=>(index===0?header.replace(/^\uFEFF/,""):header).trim().toLowerCase().replace(/[^a-z]/g,""));
      const firstNameIndex=headers.indexOf("firstname");
      const lastNameIndex=headers.indexOf("lastname");
      const photoIndex=headers.indexOf("photo");
      if(firstNameIndex<0||lastNameIndex<0){
        throw new Error("CSV must include First Name and Last Name columns. Photo is optional.");
      }

      const existingNames=new Set(employees.map(employee=>`${employee.firstName} ${employee.lastName}`.toLowerCase()));
      const imported:EmployeeRecord[]=[];
      let skippedDuplicates=0;
      for(let index=1;index<rows.length;index++){
        const row=rows[index];
        if(row.every(value=>!value.trim()))continue;
        const firstName=row[firstNameIndex]?.trim()||"";
        const lastName=row[lastNameIndex]?.trim()||"";
        if(!firstName||!lastName)throw new Error(`Row ${index+1} must include both first and last names.`);
        const photo=photoIndex<0?"":row[photoIndex]||"";
        if(photo&&!isLegacyEmployeePhoto(photo)&&!isStoredEmployeePhoto(photo)){
          throw new Error(`Row ${index+1} has an invalid photo. Use an exported CSV, a valid image data URL, or leave Photo blank.`);
        }
        const key=`${firstName} ${lastName}`.toLowerCase();
        if(existingNames.has(key)){
          skippedDuplicates++;
          continue;
        }
        existingNames.add(key);
        imported.push({id:getCurrentTime()+imported.length,firstName,lastName,photo});
      }
      setEmployees(current=>[...imported,...current]);
      recordActivities(imported.map(employee=>({action:"Added" as const,entity:"Employee",label:`${employee.firstName} ${employee.lastName}`})));
      window.alert(`Imported ${imported.length} employee${imported.length===1?"":"s"}.${skippedDuplicates?` Skipped ${skippedDuplicates} duplicate${skippedDuplicates===1?"":"s"}.`:""}`);
    }catch(error){
      window.alert(error instanceof Error?`Import failed: ${error.message}`:"Import failed due to an unknown error.");
    }finally{
      event.target.value="";
    }
  }

  async function addEmployee(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const photoInput=form.get("photo");
    const photoFile=photoInput instanceof File&&photoInput.size?photoInput:null;
    const firstName=String(form.get("firstName")).trim();
    const lastName=String(form.get("lastName")).trim();
    const id=getCurrentTime();
    setEmployeePhotoUploadError("");
    setEmployeePhotoBusy(Boolean(photoFile));
    try{
      const photo=photoFile?await uploadEmployeePhoto(photoFile,id):"";
      setEmployees(current=>[{
        id,
        firstName,
        lastName,
        photo
      },...current]);
      recordActivity("Added","Employee",`${firstName} ${lastName}`);
      setEmployeeModalOpen(false);
    }catch(error){
      console.error("Could not save employee photo",error);
      setEmployeePhotoUploadError(getErrorMessage(error,"Could not upload the employee photo to Supabase Storage."));
    }finally{
      setEmployeePhotoBusy(false);
    }
  }

  async function saveEmployeeEdit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!editingEmployee)return;
    const form=new FormData(event.currentTarget);
    const firstName=String(form.get("firstName")).trim();
    const lastName=String(form.get("lastName")).trim();
    const photoInput=form.get("photo");
    const photoFile=photoInput instanceof File&&photoInput.size?photoInput:null;
    setEmployeePhotoUploadError("");
    setEmployeePhotoBusy(Boolean(photoFile));
    try{
      const photo=photoFile?await uploadEmployeePhoto(photoFile,editingEmployee.id):editingEmployee.photo;
      setEmployees(current=>current.map(employee=>employee.id===editingEmployee.id?{
        ...employee,
        firstName,
        lastName,
        photo
      }:employee));
      recordActivity("Edited","Employee",`${editingEmployee.firstName} ${editingEmployee.lastName} → ${firstName} ${lastName}`);
      setEditingEmployee(null);
    }catch(error){
      console.error("Could not update employee photo",error);
      setEmployeePhotoUploadError(getErrorMessage(error,"Could not upload the employee photo to Supabase Storage."));
    }finally{
      setEmployeePhotoBusy(false);
    }
  }

  function addMonitor(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const monitor:MonitorRecord={
      id:getCurrentTime(),
      number:String(form.get("monitorNumber")),
      brand:String(form.get("brand")),
      size:String(form.get("size")),
      price:Number(form.get("price")),
      purchaseDate:String(form.get("purchaseDate")),
      supplier:String(form.get("supplier"))
    };
    setMonitors(current=>[monitor,...current]);
    recordActivity("Added","Monitor",monitor.number);
    event.currentTarget.reset();
    setMonitorModalOpen(false);
  }

  function addPeripheral(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!peripheralModal)return;
    const form=new FormData(event.currentTarget);
    const record:PeripheralRecord={
      id:getCurrentTime(),
      number:String(form.get("assetNumber")),
      brand:String(form.get("brand")),
      price:Number(form.get("price")),
      purchaseDate:String(form.get("purchaseDate")),
      supplier:String(form.get("supplier"))
    };
    if(peripheralModal==="Headset")setHeadsets(current=>[record,...current]);
    if(peripheralModal==="Camera")setCameras(current=>[record,...current]);
    if(peripheralModal==="Mouse")setMice(current=>[record,...current]);
    if(peripheralModal==="Keyboard")setKeyboards(current=>[record,...current]);
    recordActivity("Added",peripheralModal,record.number);
    event.currentTarget.reset();
    setPeripheralModal(null);
  }

  function savePeripheralEdit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!editingPeripheral)return;
    const form=new FormData(event.currentTarget);
    const updated:PeripheralRecord={
      ...editingPeripheral.record,
      number:String(form.get("assetNumber")),
      brand:String(form.get("brand")),
      price:Number(form.get("price")),
      purchaseDate:String(form.get("purchaseDate")),
      supplier:String(form.get("supplier"))
    };
    if(editingPeripheral.kind==="Headset")setHeadsets(current=>current.map(record=>record.id===updated.id?updated:record));
    if(editingPeripheral.kind==="Camera")setCameras(current=>current.map(record=>record.id===updated.id?updated:record));
    if(editingPeripheral.kind==="Mouse")setMice(current=>current.map(record=>record.id===updated.id?updated:record));
    if(editingPeripheral.kind==="Keyboard")setKeyboards(current=>current.map(record=>record.id===updated.id?updated:record));
    recordActivity("Edited",editingPeripheral.kind,`${editingPeripheral.record.number} → ${updated.number}`);
    setEditingPeripheral(null);
  }

  function saveCpuEdit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!editingCpu)return;
    const form=new FormData(event.currentTarget);
    const updated:CpuRecord={
      ...editingCpu,
      number:String(form.get("cpuNumber")),
      brand:String(form.get("brand")),
      price:Number(form.get("price")),
      purchaseDate:String(form.get("purchaseDate")),
      supplier:String(form.get("supplier"))
    };
    setCpus(current=>current.map(record=>record.id===updated.id?updated:record));
    recordActivity("Edited","CPU",`${editingCpu.number} → ${updated.number}`);
    setEditingCpu(null);
  }

  function saveMonitorEdit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!editingMonitor)return;
    const form=new FormData(event.currentTarget);
    const updated:MonitorRecord={
      ...editingMonitor,
      number:String(form.get("monitorNumber")),
      brand:String(form.get("brand")),
      size:String(form.get("size")),
      price:Number(form.get("price")),
      purchaseDate:String(form.get("purchaseDate")),
      supplier:String(form.get("supplier"))
    };
    setMonitors(current=>current.map(record=>record.id===updated.id?updated:record));
    recordActivity("Edited","Monitor",`${editingMonitor.number} → ${updated.number}`);
    setEditingMonitor(null);
  }

  function saveSupplierEdit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!editingSupplier)return;
    const form=new FormData(event.currentTarget);
    const updated:SupplierRecord={
      ...editingSupplier,
      name:String(form.get("supplierName")),
      contact:String(form.get("contact")),
      email:String(form.get("email")),
      phone:String(form.get("phone")),
      address:String(form.get("address"))
    };
    setSuppliers(current=>current.map(record=>record.id===updated.id?updated:record));
    recordActivity("Edited","Supplier",`${editingSupplier.name} → ${updated.name}`);
    setEditingSupplier(null);
  }

  function saveBrandEdit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!editingBrand)return;
    const form=new FormData(event.currentTarget);
    const name=String(form.get("brandName")).trim();
    if(!name)return;
    setBrands(current=>current.map(record=>record.id===editingBrand.id?{...record,name}:record));
    recordActivity("Edited","Brand",`${editingBrand.name} → ${name}`);
    setEditingBrand(null);
  }

  function saveItemEdit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!editingItem)return;
    const form=new FormData(event.currentTarget);
    const quantity=Math.max(0,Number(form.get("quantity"))||0);
    const updated:Item={
      ...editingItem,
      name:String(form.get("name")),
      sku:String(form.get("sku")),
      quantity,
      price:Number(form.get("price"))||0,
      status:quantity===0?"Out of Stock":quantity<10?"Low Stock":"In Stock"
    };
    setItems(current=>current.map(record=>record.id===updated.id?updated:record));
    recordActivity("Edited","Inventory item",`${editingItem.name} → ${updated.name}`);
    setEditingItem(null);
  }

  const visibleInventoryStations=(["12 Floor","15 Floor"] as const)
    .filter(floor=>inventoryFloorFilter==="All Floors"||floor===inventoryFloorFilter)
    .flatMap(floor=>stationsByFloor[floor]
      .filter(name=>name.toLowerCase().includes(inventoryStationSearch.toLowerCase()))
      .map(name=>({floor,name})));
  const stationQuery=stationSearch.trim().toLowerCase();
  const visibleFloorStations=stationQuery
    ?(["12 Floor","15 Floor"] as const).flatMap(floor=>stationsByFloor[floor]
      .filter(name=>name.toLowerCase().includes(stationQuery))
      .map(name=>({floor,name})))
    :stationsByFloor[selectedFloor].map(name=>({floor:selectedFloor,name}));
  const deployedStationsByEquipment:Record<AssignableEquipmentKind,Map<string,string[]>>={
    CPU:new Map(),
    Monitor:new Map(),
    Headset:new Map(),
    Camera:new Map(),
    Mouse:new Map(),
    Keyboard:new Map()
  };
  function addDeployedStation(kind:AssignableEquipmentKind,number:string|undefined,floor:string,name:string) {
    const normalizedNumber=number?.trim().toLowerCase();
    if(!normalizedNumber)return;
    const stations=deployedStationsByEquipment[kind].get(normalizedNumber);
    if(stations)stations.push(`${floor} · ${name}`);
    else deployedStationsByEquipment[kind].set(normalizedNumber,[`${floor} · ${name}`]);
  }
  (["12 Floor","15 Floor"] as const).forEach(floor=>{
    stationsByFloor[floor].forEach(name=>{
      const key=`${floor}:${name}`;
      const monitorsAtStation=stationMonitorAssignments[key];
      const peripheralsAtStation=stationPeripheralAssignments[key];
      addDeployedStation("CPU",stationCpuAssignments[key],floor,name);
      addDeployedStation("Monitor",monitorsAtStation?.monitor1,floor,name);
      addDeployedStation("Monitor",monitorsAtStation?.monitor2,floor,name);
      addDeployedStation("Headset",peripheralsAtStation?.headset,floor,name);
      addDeployedStation("Camera",peripheralsAtStation?.camera,floor,name);
      addDeployedStation("Mouse",peripheralsAtStation?.mouse,floor,name);
      addDeployedStation("Keyboard",peripheralsAtStation?.keyboard,floor,name);
    });
  });
  function getVisibleEquipmentRecords<T extends CpuRecord|MonitorRecord|PeripheralRecord>(kind:CsvEquipmentKind,records:T[]) {
    const {search,status}=equipmentFilters[kind];
    const query=search.trim().toLowerCase();
    return records.filter(record=>{
      const assignedStations=deployedStationsByEquipment[kind].get(record.number.trim().toLowerCase())||[];
      const isDeployed=assignedStations.length>0;
      const matchesStatus=status==="All"||(status==="Deployed"?isDeployed:!isDeployed);
      const searchFields=[record.number,record.brand,record.supplier,record.purchaseDate,record.price.toFixed(2),...("size" in record?[record.size]:[]),...assignedStations];
      const matchesSearch=!query||searchFields.some(value=>value.toLowerCase().includes(query));
      return matchesStatus&&matchesSearch;
    });
  }
  function equipmentStatusHeader(kind:CsvEquipmentKind) {
    return <div className="cpu-status-heading"><span>Status</span><select className="cpu-status-filter" value={equipmentFilters[kind].status} onChange={event=>{
      const value=event.target.value;
      if(value==="All"||value==="Deployed"||value==="Vacant")setEquipmentFilters(current=>({...current,[kind]:{...current[kind],status:value}}));
    }} aria-label={`Filter ${kind.toLowerCase()} by status`}><option value="All">All</option><option value="Deployed">Deployed</option><option value="Vacant">Vacant</option></select></div>;
  }
  function equipmentSearchToolbar(kind:CsvEquipmentKind) {
    const searchLabels:Record<CsvEquipmentKind,string>={Monitor:"monitors",Headset:"headsets",Camera:"cameras",Mouse:"mice",Keyboard:"keyboards"};
    return <div className="table-toolbar cpu-toolbar"><div className="search"><Icon name="search" size={16}/><input value={equipmentFilters[kind].search} onChange={event=>setEquipmentFilters(current=>({...current,[kind]:{...current[kind],search:event.target.value}}))} placeholder={`Search ${searchLabels[kind]}...`} aria-label={`Search ${searchLabels[kind]}`}/></div></div>;
  }
  const visibleMonitors=getVisibleEquipmentRecords("Monitor",monitors);
  const visibleHeadsets=getVisibleEquipmentRecords("Headset",headsets);
  const visibleCameras=getVisibleEquipmentRecords("Camera",cameras);
  const visibleMice=getVisibleEquipmentRecords("Mouse",mice);
  const visibleKeyboards=getVisibleEquipmentRecords("Keyboard",keyboards);
  const cpuQuery=cpuSearch.trim().toLowerCase();
  const visibleCpus=cpus.filter(cpu=>{
    const assignedStations=deployedStationsByEquipment.CPU.get(cpu.number.trim().toLowerCase())||[];
    const isDeployed=assignedStations.length>0;
    const matchesStatus=cpuStatusFilter==="All"||(cpuStatusFilter==="Deployed"?isDeployed:!isDeployed);
    const matchesSearch=!cpuQuery||[cpu.number,cpu.brand,cpu.supplier,cpu.purchaseDate,cpu.price.toFixed(2),...assignedStations]
      .some(value=>value.toLowerCase().includes(cpuQuery));
    return matchesStatus&&matchesSearch;
  });
  const detailStationKey=selectedStation?stationKey(selectedStation):"";
  const detailStationEquipment={...emptyEquipment,...stationEquipment[detailStationKey]};
  const detailCpuNumber=stationCpuAssignments[detailStationKey]||"";
  const detailMonitorAssignments=stationMonitorAssignments[detailStationKey]||{monitor1:"",monitor2:""};
  const detailPeripheralAssignments=stationPeripheralAssignments[detailStationKey]||{headset:"",camera:"",mouse:"",keyboard:""};
  const detailStationEmployee=stationEmployeeAssignments[detailStationKey]||"";
  const stationDetailAssets=[
    {label:"CPU",number:detailCpuNumber,quantity:detailStationEquipment.cpu,record:cpus.find(record=>record.number===detailCpuNumber)},
    {label:"Monitor 1",number:detailMonitorAssignments.monitor1,quantity:detailStationEquipment.monitor1,record:monitors.find(record=>record.number===detailMonitorAssignments.monitor1)},
    {label:"Monitor 2",number:detailMonitorAssignments.monitor2,quantity:detailStationEquipment.monitor2,record:monitors.find(record=>record.number===detailMonitorAssignments.monitor2)},
    {label:"Headset",number:detailPeripheralAssignments.headset,quantity:detailStationEquipment.headset,record:headsets.find(record=>record.number===detailPeripheralAssignments.headset)},
    {label:"Camera",number:detailPeripheralAssignments.camera,quantity:detailStationEquipment.camera,record:cameras.find(record=>record.number===detailPeripheralAssignments.camera)},
    {label:"Mouse",number:detailPeripheralAssignments.mouse,quantity:detailStationEquipment.mouse,record:mice.find(record=>record.number===detailPeripheralAssignments.mouse)},
    {label:"Keyboard",number:detailPeripheralAssignments.keyboard,quantity:detailStationEquipment.keyboard,record:keyboards.find(record=>record.number===detailPeripheralAssignments.keyboard)}
  ];

  if(!supabase)return <main className="auth-page">
    <section className="auth-card">
      <Image className="auth-logo" src="/5elk-logo.png" width={468} height={484} alt="Own It inventory logo"/>
      <h1>Connect your inventory</h1>
      <p>Supabase settings are missing. Add your project URL and publishable key to <code>.env.local</code>, then restart the app.</p>
      <pre>NEXT_PUBLIC_SUPABASE_URL{"\n"}NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY</pre>
    </section>
  </main>;

  if(authLoading)return <main className="storage-screen"><p>Connecting to Supabase…</p></main>;

  if(!user)return <main className="auth-page">
    <div className="auth-layout">
      <section className="auth-showcase" aria-label="Own It Inventory">
        {authShowcasePhotos.map((photo,index)=><Image
          key={photo}
          className={`auth-showcase-photo${index===authShowcaseIndex?" active":""}`}
          src={photo}
          alt=""
          aria-hidden="true"
          fill
          sizes="(max-width: 720px) 100vw, 50vw"
          loading="eager"
        />)}
        <Image className="auth-showcase-logo" src="/5elk-logo.png" width={468} height={484} alt="Own It inventory logo"/>
        <div className="auth-showcase-copy">
          <p>INVENTORY MANAGEMENT</p>
          <h2>Keep your inventory in view.</h2>
          <span>Manage your equipment, stations, and team in one place.</span>
        </div>
        <div className="auth-showcase-indicators" role="group" aria-label="Choose a background photo">
          {authShowcasePhotos.map((photo,index)=><button
            key={photo}
            type="button"
            className={index===authShowcaseIndex?"active":""}
            aria-label={`Show background photo ${index+1}`}
            aria-pressed={index===authShowcaseIndex}
            onClick={()=>setAuthShowcaseIndex(index)}
          />)}
        </div>
      </section>
      <form className="auth-card" onSubmit={handleAuthSubmit}>
        <p className="auth-form-eyebrow">{authMode==="signUp"?"GET STARTED":"WELCOME BACK"}</p>
        <h1>{authMode==="signUp"?"Create an account":"Sign in"}</h1>
        <p className="auth-form-description">{authMode==="signUp"?"Create an account to access your inventory.":"Sign in to continue to your inventory."}</p>
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={6} autoComplete={authMode==="signUp"?"new-password":"current-password"} /></label>
        {authError&&<p className="auth-error" role="alert">{authError}</p>}
        {authMessage&&<p className="auth-message" role="status">{authMessage}</p>}
        <button type="submit" className="add-button auth-submit" disabled={authBusy}>{authBusy?"Please wait…":authMode==="signUp"?"Create account":"Sign in"}</button>
        <button type="button" className="auth-mode-toggle" disabled={authBusy} onClick={()=>{setAuthMode(mode=>mode==="signIn"?"signUp":"signIn");setAuthError("");setAuthMessage("");}}>
          {authMode==="signUp"?"Already have an account? Sign in":"New here? Create an account"}
        </button>
      </form>
    </div>
  </main>;

  if(cloudLoadError)return <main className="auth-page">
    <section className="auth-card">
      <Image className="auth-logo" src="/5elk-logo.png" width={468} height={484} alt="Own It inventory logo"/>
      <h1>Could not load inventory</h1>
      <p className="auth-error" role="alert">{cloudLoadError}</p>
      {databaseSetupRequired&&<p>Open your project&apos;s <a className="auth-sql-link" href="https://supabase.com/dashboard/project/hcjziwaayggtrtzvjcki/sql/new" target="_blank" rel="noreferrer">Supabase SQL Editor</a>, run <code>supabase/schema.sql</code> if needed and then <code>supabase/shared-roles-inventory.sql</code> from this project, then retry.</p>}
      <div className="auth-actions"><button type="button" className="add-button" onClick={retryCloudLoad}>Retry</button><button type="button" className="filter-button" onClick={handleSignOut}>Sign out</button></div>
    </section>
    {signOutConfirmation}
  </main>;

  if(!hydrated)return <main className="storage-screen"><p>Loading your Supabase inventory…</p></main>;

  const employeePhotoUrl=(photo:string)=>isLegacyEmployeePhoto(photo)?photo:employeePhotoUrls[photo]??"";

  return <main className="app-shell">
    <aside className="sidebar">
      <div className="brand"><Image className="brand-logo" src="/5elk-logo.png" width={468} height={484} alt="Own It inventory logo"/></div>
      <nav>
        {["Dashboard","Reports","Suppliers and Brand","All Employees","Stations",...(isAdmin?["User management"]:[])].map(page=><button key={page} className={activePage===page?"active":""} onClick={()=>{
          if(page==="User management"){
            setUserManagementLoading(true);
            setUserManagementError("");
          }
          setActivePage(page);
        }}>
          <Icon name={page==="Dashboard"?"box":page==="Reports"?"chart":page==="Suppliers and Brand"||page==="All Employees"||page==="User management"?"users":"grid"} />
          {page}
        </button>)}
        <div className="nav-group">
          <button id="assets-menu-toggle" type="button" className={`nav-group-toggle ${assetPages.some(page=>page===activePage)?"active":""}`} aria-label={`Assets menu, ${assetsMenuOpen?"expanded":"collapsed"}`} title={assetsMenuOpen?"Collapse Assets menu":"Expand Assets menu"} aria-expanded={assetsMenuOpen} aria-controls="assets-subnav" onClick={()=>setAssetsMenuOpen(open=>!open)}>
            <span className="nav-group-icon"><Icon name="assets"/></span><span className="nav-group-label">Assets</span><span className="nav-group-chevron" aria-hidden="true"><Icon name="chevron" size={14}/></span>
          </button>
          <div id="assets-subnav" className="nav-group-children" role="group" aria-label="Asset dashboards" hidden={!assetsMenuOpen}>
            {assetPages.map(page=><button type="button" key={page} className={activePage===page?"active":""} aria-label={page} title={page} onClick={()=>{setActivePage(page);setAssetsMenuOpen(true);}}>
              <Icon name={page==="CPU"?"cpu":page==="Monitor"?"monitor":page==="Headset"?"headset":page==="Camera"?"camera":page==="Mouse"?"mouse":"keyboard"}/><span>{page}</span>
            </button>)}
          </div>
        </div>
      </nav>
      <div className="sidebar-footer"><div className="avatar">OI</div><div className="sidebar-account"><strong>{isAdmin?"Admin":"User"}</strong><small title={user.email??""}>{user.email}</small></div><button type="button" className="icon-button" onClick={handleSignOut} disabled={authBusy} title="Sign out" aria-label="Sign out"><Icon name="logout" size={16}/></button></div>
    </aside>
    <section className="content">
      {storageError&&<div className="storage-alert" role="alert"><span>{storageError.message}</span><button type="button" className="filter-button" onClick={retryLocalStorage}>Retry</button></div>}
      {cloudSaveError&&<div className="storage-alert" role="alert"><span>{cloudSaveError}</span><button type="button" className="filter-button" onClick={retryCloudSave}>Retry cloud save</button></div>}
      {employeePhotoUploadError&&<div className="storage-alert" role="alert"><span>{employeePhotoUploadError}</span>{employees.some(employee=>isLegacyEmployeePhoto(employee.photo))&&<button type="button" className="filter-button" onClick={retryEmployeePhotoMigration}>Retry photo migration</button>}</div>}
      {employeePhotoUrlError&&<div className="storage-alert" role="alert"><span>{employeePhotoUrlError}</span><button type="button" className="filter-button" onClick={retryEmployeePhotoUrls}>Retry photo links</button></div>}
      {employeeStorageCleanupError&&<div className="storage-alert" role="alert"><span>{employeeStorageCleanupError}</span><button type="button" className="filter-button" onClick={retryEmployeeStorageCleanup}>Retry cleanup</button></div>}
      {activePage==="Stations" ? <>
        <header className="employee-header"><div><h1>Stations</h1></div><div className="header-actions employee-header-actions">
          {isAdmin&&<><input ref={stationImportRef} className="employee-import-input" type="file" accept=".csv,text/csv" onChange={importStations} aria-label="Import station CSV" hidden/>
          <button type="button" className="filter-button employee-transfer-button" onClick={()=>stationImportRef.current?.click()}><Icon name="upload" size={16}/>Import CSV</button>
          <button type="button" className="filter-button employee-transfer-button" onClick={exportStations}><Icon name="download" size={16}/>Export CSV</button></>}
          <button type="button" className="add-button" onClick={()=>setStationFormOpen(true)} aria-expanded={stationFormOpen} aria-controls="station-create-form"><Icon name="plus"/>Add station</button>
        </div></header>
        <div className="floor-tabs">
          {["12 Floor","15 Floor"].map(floor=><button key={floor} className={selectedFloor===floor?"active":""} onClick={()=>{setSelectedFloor(floor);closeStationDetails();}}>{floor}</button>)}
        </div>
        <div className="station-search-toolbar">
          <div className="search"><Icon name="search" size={16}/><input value={stationSearch} onChange={event=>setStationSearch(event.target.value)} placeholder="Search stations..." aria-label="Search stations"/></div>
        </div>
        {stationFormOpen&&<form id="station-create-form" className="station-form station-form-compact" onSubmit={addStation}>
          <label className="station-input-label">
            <span>Station number</span>
            <input autoFocus value={stationName} onChange={event=>setStationName(event.target.value)} required placeholder="e.g. Station 1" />
          </label>
          <button type="submit" className="station-add-button">Create station</button>
          <button type="button" className="station-cancel-button" onClick={()=>{setStationName("");setStationFormOpen(false);}}>Cancel</button>
        </form>}
        {selectedStation&&(stationDetailsModalOpen||stationDetailsViewOpen)&&<div
          className="modal-backdrop station-details-backdrop"
          onMouseDown={event=>event.target===event.currentTarget&&closeStationDetails()}
        ><div
          className={`station-detail station-details-modal modal${stationDetailsViewOpen?" station-details-view":""}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby="station-details-title"
        >
          <div className="station-detail-heading">
            <div><p className="eyebrow">{selectedFloor}</p><h2 id="station-details-title">{stationDetailsViewOpen?"Station details":"Edit station details"}</h2><p className="station-details-name">{selectedStation}</p></div>
            <button type="button" onClick={closeStationDetails} aria-label="Close station details">×</button>
          </div>
          {stationDetailsViewOpen?<div className="station-readonly-content">
            <div className="station-readonly-employee"><span>Employee</span><strong>{detailStationEmployee||"Unassigned"}</strong></div>
            <div className="station-readonly-grid">
              {stationDetailAssets.map(asset=><section className="station-readonly-asset" key={asset.label}>
                <div className="station-readonly-asset-heading"><div><span>{asset.label}</span><strong>{asset.number||"Not assigned"}</strong></div><small>{asset.quantity} {asset.quantity===1?"item":"items"}</small></div>
                {asset.record&&<dl className="station-asset-metadata">
                  <div><dt>Brand</dt><dd>{asset.record.brand||"—"}</dd></div>
                  {"size" in asset.record&&typeof asset.record.size==="string"&&<div><dt>Size</dt><dd>{asset.record.size||"—"}</dd></div>}
                  <div><dt>Supplier</dt><dd>{asset.record.supplier||"—"}</dd></div>
                  <div><dt>Purchase date</dt><dd>{asset.record.purchaseDate||"—"}</dd></div>
                  <div><dt>Price</dt><dd>{asset.record.price.toFixed(2)}</dd></div>
                </dl>}
              </section>)}
            </div>
            <div className="station-readonly-total">Total equipment: {Object.values(detailStationEquipment).reduce((total,quantity)=>total+quantity,0)} items</div>
          </div>:<div className="equipment-form">
            <label>
              <span>Employee name</span>
              <select value={stationEmployeeAssignments[stationKey(selectedStation)]||""} onChange={event=>updateStationEmployee(event.target.value)}>
                <option value="">No employee assigned</option>
                {availableEmployees(selectedStation).map(employee=><option key={employee.id} value={`${employee.firstName} ${employee.lastName}`}>{employee.firstName} {employee.lastName}</option>)}
              </select>
            </label>
            {([
              ["cpu","CPU"],
              ["monitor1","Monitor 1"],
              ["monitor2","Monitor 2"],
              ["headset","Headset"],
              ["camera","Camera"],
              ["mouse","Mouse"],
              ["keyboard","Keyboard"]
            ] as [keyof StationEquipment,string][]).map(([field,label])=>{
              const data={...emptyEquipment,...stationEquipment[stationKey(selectedStation)]};
              if(field==="cpu")return <label key={field}>
                <span>CPU</span>
                <select value={stationCpuAssignments[stationKey(selectedStation)]||""} onChange={event=>updateStationCpu(event.target.value)}>
                  <option value="">No CPU assigned</option>
                  {availableCpus(selectedStation).map(cpu=><option key={cpu.id} value={cpu.number}>{cpu.number}</option>)}
                </select>
              </label>;
              if(field==="monitor1"||field==="monitor2")return <label key={field}>
                <span>{label}</span>
                <select value={stationMonitorAssignments[stationKey(selectedStation)]?.[field]||""} onChange={event=>updateStationMonitor(field,event.target.value)}>
                  <option value="">No monitor assigned</option>
                  {availableMonitors(field,selectedStation).map(monitor=><option key={monitor.id} value={monitor.number}>{monitor.number}</option>)}
                </select>
              </label>;
              if(field==="headset"||field==="camera"||field==="mouse"||field==="keyboard")return <label key={field}>
                <span>{label}</span>
                <select value={stationPeripheralAssignments[stationKey(selectedStation)]?.[field]||""} onChange={event=>updateStationPeripheral(field,event.target.value)}>
                  <option value="">No {field} assigned</option>
                  {availablePeripherals(field,selectedStation).map(record=><option key={record.id} value={record.number}>{record.number}</option>)}
                </select>
              </label>;
              return <label key={field}>
                <span>{label}</span>
                <input type="number" min="0" value={data[field]} onFocus={event=>{event.currentTarget.dataset.initialValue=event.currentTarget.value;}} onBlur={event=>{
                  if(event.currentTarget.value!==event.currentTarget.dataset.initialValue)recordActivity("Edited","Station equipment",`${selectedFloor} · ${selectedStation} · ${label}`);
                }} onChange={event=>updateEquipment(field,event.target.value)} />
              </label>;
            })}
          </div>}
          <div className="modal-actions"><button type="button" className="add-button" onClick={closeStationDetails}>{stationDetailsViewOpen?"Close":"Done"}</button></div>
        </div></div>}
        <div className="inventory-station-grid station-dashboard-grid">
          {visibleFloorStations.map(({floor,name})=>{
            const key=`${floor}:${name}`;
            const equipment=stationEquipment[key]||emptyEquipment;
            const itemCount=Object.values(equipment).reduce((sum,quantity)=>sum+quantity,0);
            const assignedCpu=stationCpuAssignments[key];
            const assignedMonitors=stationMonitorAssignments[key];
            const monitorLabels=[assignedMonitors?.monitor1,assignedMonitors?.monitor2].filter(Boolean).join(", ");
            const assignedEmployeeName=stationEmployeeAssignments[key];
            const assignedEmployee=employees.find(employee=>`${employee.firstName} ${employee.lastName}`===assignedEmployeeName);
            return <article className={`employee-card inventory-station-card station-dashboard-card ${selectedStation===name&&selectedFloor===floor?"selected":""}`} key={key} onClick={()=>{setSelectedFloor(floor);setSelectedStation(name);setStationDetailsModalOpen(false);setStationDetailsViewOpen(true);}}>
              <div className="employee-photo inventory-station-photo">
                {assignedEmployee&&employeePhotoUrl(assignedEmployee.photo)?<img src={employeePhotoUrl(assignedEmployee.photo)} alt={`${assignedEmployee.firstName} ${assignedEmployee.lastName}`}/>:assignedEmployee?<span>{assignedEmployee.firstName.charAt(0)}{assignedEmployee.lastName.charAt(0)}</span>:<span>—</span>}
              </div>
              <div className="employee-info inventory-station-info"><p>{floor} · {name}</p><h2>{assignedEmployeeName||"Unassigned"}</h2></div>
              <div className="inventory-station-details">
                <div>{assignedCpu||"—"}</div>
                <div>{monitorLabels||"—"}</div>
                <div>{itemCount} items</div>
              </div>
              <div className="station-actions" onClick={event=>event.stopPropagation()}>
                <button type="button" className="station-action-button" onClick={()=>setQrStation({floor,name})} title={`Show QR code for ${name}`} aria-label={`Show QR code for ${floor} ${name}`}><Icon name="qr" size={14}/></button>
                <button type="button" className="station-action-button" onClick={()=>editStation(name,floor)} title={`Edit ${name}`} aria-label={`Edit ${name}`}><Icon name="edit" size={14}/></button>
                {isAdmin&&<button type="button" className="station-action-button delete" onClick={()=>{if(window.confirm(`Delete ${name}?`))deleteStation(name,floor);}} title={`Delete ${name}`} aria-label={`Delete ${name}`}><Icon name="delete" size={14}/></button>}
              </div>
            </article>;
          })}
        </div>
        {!visibleFloorStations.length&&<div className="stations-empty">{stationQuery?"No stations match your search":stationsByFloor[selectedFloor].length?`No stations have been added to ${selectedFloor}`:"No stations have been added"}</div>}
      </> : activePage==="CPU" ? <>
      <header><div><h1>CPU</h1></div><div className="header-actions employee-header-actions">
        {isAdmin&&<><input ref={cpuImportRef} className="employee-import-input" type="file" accept=".csv,text/csv" onChange={importCpus} aria-label="Import CPU CSV" hidden/>
        <button type="button" className="filter-button employee-transfer-button" onClick={()=>cpuImportRef.current?.click()}><Icon name="upload" size={16}/>Import CSV</button>
        <button type="button" className="filter-button employee-transfer-button" onClick={exportCpus}><Icon name="download" size={16}/>Export CSV</button></>}
        <button type="button" className="add-button" onClick={()=>setCpuModalOpen(true)}><Icon name="plus"/>Add CPU</button>
      </div></header>
      <div className="table-card cpu-table">
        <div className="table-toolbar cpu-toolbar">
          <div className="search"><Icon name="search" size={16}/><input value={cpuSearch} onChange={event=>setCpuSearch(event.target.value)} placeholder="Search CPUs..." aria-label="Search CPUs"/></div>
        </div>
        <div className="table-wrap"><table><thead><tr><th>CPU number</th><th>Brand</th><th>Price</th><th>Date of purchase</th><th>Supplier</th><th><div className="cpu-status-heading"><span>Status</span><select className="cpu-status-filter" value={cpuStatusFilter} onChange={event=>{
          const value=event.target.value;
          if(value==="All"||value==="Deployed"||value==="Vacant")setCpuStatusFilter(value);
        }} aria-label="Filter CPUs by status"><option value="All">All</option><option value="Deployed">Deployed</option><option value="Vacant">Vacant</option></select></div></th><th>Station</th><th></th></tr></thead>
          <tbody>{visibleCpus.map(cpu=>{
            const assignedStations=deployedStationsByEquipment.CPU.get(cpu.number.trim().toLowerCase())||[];
            const isDeployed=assignedStations.length>0;
            return <tr key={cpu.id}>
            <td><div className="item-name"><span className="product-icon"><Icon name="cpu" size={16}/></span><strong>{cpu.number}</strong></div></td>
            <td>{cpu.brand}</td><td>${cpu.price.toFixed(2)}</td><td>{cpu.purchaseDate}</td><td>{cpu.supplier||"—"}</td>
            <td><span className={`status ${isDeployed?"deployed":"vacant"}`}>{isDeployed?"Deployed":"Vacant"}</span></td>
            <td>{assignedStations.join(", ")||"—"}</td>
            <td><RowActions label={cpu.number}
              onEdit={()=>setEditingCpu(cpu)}
              onDelete={()=>{if(window.confirm(`Delete ${cpu.number}?`))deleteCpu(cpu);}}
              canDelete={isAdmin}
            /></td>
          </tr>;
          })}</tbody></table>
          {!visibleCpus.length&&<div className="empty">{cpus.length?"No CPUs match the selected filters":"No CPU records added"}</div>}
        </div>
      </div>
      </> : activePage==="Monitor" ? <>
        <header><div><h1>Monitor</h1></div><div className="header-actions employee-header-actions">
          {isAdmin&&<><input ref={equipmentImportRef} className="employee-import-input" type="file" accept=".csv,text/csv" onChange={event=>importEquipmentCsv(event,"Monitor")} aria-label="Import monitor CSV" hidden/>
          <button type="button" className="filter-button employee-transfer-button" onClick={()=>equipmentImportRef.current?.click()}><Icon name="upload" size={16}/>Import CSV</button>
          <button type="button" className="filter-button employee-transfer-button" onClick={()=>exportEquipmentCsv("Monitor")}><Icon name="download" size={16}/>Export CSV</button></>}
          <button type="button" className="add-button" onClick={()=>setMonitorModalOpen(true)}><Icon name="plus"/>Add monitor</button>
        </div></header>
      <div className="table-card cpu-table">
        {equipmentSearchToolbar("Monitor")}
        <div className="table-wrap"><table><thead><tr><th>Monitor number</th><th>Brand</th><th>Size</th><th>Price</th><th>Date of purchase</th><th>Supplier</th><th>{equipmentStatusHeader("Monitor")}</th><th>Station</th><th></th></tr></thead>
          <tbody>{visibleMonitors.map(monitor=>{
            const assignedStations=deployedStationsByEquipment.Monitor.get(monitor.number.trim().toLowerCase())||[];
            const isDeployed=assignedStations.length>0;
            return <tr key={monitor.id}>
              <td><div className="item-name"><span className="product-icon"><Icon name="monitor" size={16}/></span><strong>{monitor.number}</strong></div></td>
              <td>{monitor.brand}</td><td>{monitor.size}</td><td>${monitor.price.toFixed(2)}</td><td>{monitor.purchaseDate}</td><td>{monitor.supplier||"—"}</td>
              <td><span className={`status ${isDeployed?"deployed":"vacant"}`}>{isDeployed?"Deployed":"Vacant"}</span></td>
              <td>{assignedStations.join(", ")||"—"}</td>
              <td><RowActions label={monitor.number}
                onEdit={()=>setEditingMonitor(monitor)}
                onDelete={()=>{if(window.confirm(`Delete ${monitor.number}?`))deleteMonitor(monitor);}}
                canDelete={isAdmin}
              /></td>
            </tr>;
          })}</tbody></table>
          {!visibleMonitors.length&&<div className="empty">{monitors.length?"No monitors match the selected filters":"No monitor records added"}</div>}
        </div>
      </div>
      </> : activePage==="Headset" ? <>
      <header><div><h1>Headset</h1></div><div className="header-actions employee-header-actions">
        {isAdmin&&<><input ref={equipmentImportRef} className="employee-import-input" type="file" accept=".csv,text/csv" onChange={event=>importEquipmentCsv(event,"Headset")} aria-label="Import headset CSV" hidden/>
        <button type="button" className="filter-button employee-transfer-button" onClick={()=>equipmentImportRef.current?.click()}><Icon name="upload" size={16}/>Import CSV</button>
        <button type="button" className="filter-button employee-transfer-button" onClick={()=>exportEquipmentCsv("Headset")}><Icon name="download" size={16}/>Export CSV</button></>}
        <button type="button" className="add-button" onClick={()=>setPeripheralModal("Headset")}><Icon name="plus"/>Add headset</button>
      </div></header>
      <div className="table-card cpu-table">{equipmentSearchToolbar("Headset")}<div className="table-wrap"><table><thead><tr><th>Headset number</th><th>Brand</th><th>Price</th><th>Date of purchase</th><th>Supplier</th><th>{equipmentStatusHeader("Headset")}</th><th>Station</th><th></th></tr></thead><tbody>{visibleHeadsets.map(record=>{
        const assignedStations=deployedStationsByEquipment.Headset.get(record.number.trim().toLowerCase())||[];
        const isDeployed=assignedStations.length>0;
        return <tr key={record.id}>
          <td><div className="item-name"><span className="product-icon">H</span><strong>{record.number}</strong></div></td><td>{record.brand}</td><td>${record.price.toFixed(2)}</td><td>{record.purchaseDate}</td><td>{record.supplier||"—"}</td>
          <td><span className={`status ${isDeployed?"deployed":"vacant"}`}>{isDeployed?"Deployed":"Vacant"}</span></td><td>{assignedStations.join(", ")||"—"}</td>
          <td><RowActions label={record.number} onEdit={()=>setEditingPeripheral({kind:"Headset",record})} onDelete={()=>{if(window.confirm(`Delete ${record.number}?`))deletePeripheral("Headset",record);}} canDelete={isAdmin}/></td>
        </tr>;
      })}</tbody></table>{!visibleHeadsets.length&&<div className="empty">{headsets.length?"No headsets match the selected filters":"No headset records added"}</div>}</div></div>
      </> : activePage==="Camera" ? <>
      <header><div><h1>Camera</h1></div><div className="header-actions employee-header-actions">
        {isAdmin&&<><input ref={equipmentImportRef} className="employee-import-input" type="file" accept=".csv,text/csv" onChange={event=>importEquipmentCsv(event,"Camera")} aria-label="Import camera CSV" hidden/>
        <button type="button" className="filter-button employee-transfer-button" onClick={()=>equipmentImportRef.current?.click()}><Icon name="upload" size={16}/>Import CSV</button>
        <button type="button" className="filter-button employee-transfer-button" onClick={()=>exportEquipmentCsv("Camera")}><Icon name="download" size={16}/>Export CSV</button></>}
        <button type="button" className="add-button" onClick={()=>setPeripheralModal("Camera")}><Icon name="plus"/>Add camera</button>
      </div></header>
      <div className="table-card cpu-table">{equipmentSearchToolbar("Camera")}<div className="table-wrap"><table><thead><tr><th>Camera number</th><th>Brand</th><th>Price</th><th>Date of purchase</th><th>Supplier</th><th>{equipmentStatusHeader("Camera")}</th><th>Station</th><th></th></tr></thead><tbody>{visibleCameras.map(record=>{
        const assignedStations=deployedStationsByEquipment.Camera.get(record.number.trim().toLowerCase())||[];
        const isDeployed=assignedStations.length>0;
        return <tr key={record.id}>
          <td><div className="item-name"><span className="product-icon">C</span><strong>{record.number}</strong></div></td><td>{record.brand}</td><td>${record.price.toFixed(2)}</td><td>{record.purchaseDate}</td><td>{record.supplier||"—"}</td>
          <td><span className={`status ${isDeployed?"deployed":"vacant"}`}>{isDeployed?"Deployed":"Vacant"}</span></td><td>{assignedStations.join(", ")||"—"}</td>
          <td><RowActions label={record.number} onEdit={()=>setEditingPeripheral({kind:"Camera",record})} onDelete={()=>{if(window.confirm(`Delete ${record.number}?`))deletePeripheral("Camera",record);}} canDelete={isAdmin}/></td>
        </tr>;
      })}</tbody></table>{!visibleCameras.length&&<div className="empty">{cameras.length?"No cameras match the selected filters":"No camera records added"}</div>}</div></div>
      </> : activePage==="Mouse" ? <>
      <header><div><h1>Mouse</h1></div><div className="header-actions employee-header-actions">
        {isAdmin&&<><input ref={equipmentImportRef} className="employee-import-input" type="file" accept=".csv,text/csv" onChange={event=>importEquipmentCsv(event,"Mouse")} aria-label="Import mouse CSV" hidden/>
        <button type="button" className="filter-button employee-transfer-button" onClick={()=>equipmentImportRef.current?.click()}><Icon name="upload" size={16}/>Import CSV</button>
        <button type="button" className="filter-button employee-transfer-button" onClick={()=>exportEquipmentCsv("Mouse")}><Icon name="download" size={16}/>Export CSV</button></>}
        <button type="button" className="add-button" onClick={()=>setPeripheralModal("Mouse")}><Icon name="plus"/>Add mouse</button>
      </div></header>
      <div className="table-card cpu-table">{equipmentSearchToolbar("Mouse")}<div className="table-wrap"><table><thead><tr><th>Mouse number</th><th>Brand</th><th>Price</th><th>Date of purchase</th><th>Supplier</th><th>{equipmentStatusHeader("Mouse")}</th><th>Station</th><th></th></tr></thead><tbody>{visibleMice.map(record=>{
        const assignedStations=deployedStationsByEquipment.Mouse.get(record.number.trim().toLowerCase())||[];
        const isDeployed=assignedStations.length>0;
        return <tr key={record.id}>
          <td><div className="item-name"><span className="product-icon">M</span><strong>{record.number}</strong></div></td><td>{record.brand}</td><td>${record.price.toFixed(2)}</td><td>{record.purchaseDate}</td><td>{record.supplier||"—"}</td>
          <td><span className={`status ${isDeployed?"deployed":"vacant"}`}>{isDeployed?"Deployed":"Vacant"}</span></td><td>{assignedStations.join(", ")||"—"}</td>
          <td><RowActions label={record.number} onEdit={()=>setEditingPeripheral({kind:"Mouse",record})} onDelete={()=>{if(window.confirm(`Delete ${record.number}?`))deletePeripheral("Mouse",record);}} canDelete={isAdmin}/></td>
        </tr>;
      })}</tbody></table>{!visibleMice.length&&<div className="empty">{mice.length?"No mice match the selected filters":"No mouse records added"}</div>}</div></div>
      </> : activePage==="Keyboard" ? <>
      <header><div><h1>Keyboard</h1></div><div className="header-actions employee-header-actions">
        {isAdmin&&<><input ref={equipmentImportRef} className="employee-import-input" type="file" accept=".csv,text/csv" onChange={event=>importEquipmentCsv(event,"Keyboard")} aria-label="Import keyboard CSV" hidden/>
        <button type="button" className="filter-button employee-transfer-button" onClick={()=>equipmentImportRef.current?.click()}><Icon name="upload" size={16}/>Import CSV</button>
        <button type="button" className="filter-button employee-transfer-button" onClick={()=>exportEquipmentCsv("Keyboard")}><Icon name="download" size={16}/>Export CSV</button></>}
        <button type="button" className="add-button" onClick={()=>setPeripheralModal("Keyboard")}><Icon name="plus"/>Add keyboard</button>
      </div></header>
      <div className="table-card cpu-table">{equipmentSearchToolbar("Keyboard")}<div className="table-wrap"><table><thead><tr><th>Keyboard number</th><th>Brand</th><th>Price</th><th>Date of purchase</th><th>Supplier</th><th>{equipmentStatusHeader("Keyboard")}</th><th>Station</th><th></th></tr></thead><tbody>{visibleKeyboards.map(record=>{
        const assignedStations=deployedStationsByEquipment.Keyboard.get(record.number.trim().toLowerCase())||[];
        const isDeployed=assignedStations.length>0;
        return <tr key={record.id}>
          <td><div className="item-name"><span className="product-icon">K</span><strong>{record.number}</strong></div></td><td>{record.brand}</td><td>${record.price.toFixed(2)}</td><td>{record.purchaseDate}</td><td>{record.supplier||"—"}</td>
          <td><span className={`status ${isDeployed?"deployed":"vacant"}`}>{isDeployed?"Deployed":"Vacant"}</span></td><td>{assignedStations.join(", ")||"—"}</td>
          <td><RowActions label={record.number} onEdit={()=>setEditingPeripheral({kind:"Keyboard",record})} onDelete={()=>{if(window.confirm(`Delete ${record.number}?`))deletePeripheral("Keyboard",record);}} canDelete={isAdmin}/></td>
        </tr>;
      })}</tbody></table>{!visibleKeyboards.length&&<div className="empty">{keyboards.length?"No keyboards match the selected filters":"No keyboard records added"}</div>}</div></div>
      </> : activePage==="All Employees" ? <>
      <header className="employee-header"><div><h1>All Employees</h1></div><div className="header-actions employee-header-actions">
        {isAdmin&&<><input ref={employeeImportRef} className="employee-import-input" type="file" accept=".csv,text/csv" onChange={importEmployees} aria-label="Import employee CSV" hidden/>
        <button type="button" className="filter-button employee-transfer-button" onClick={()=>employeeImportRef.current?.click()}><Icon name="upload" size={16}/>Import CSV</button>
        <button type="button" className="filter-button employee-transfer-button" onClick={exportEmployees}><Icon name="download" size={16}/>Export CSV</button></>}
        <button className="add-button" onClick={()=>setEmployeeModalOpen(true)}><Icon name="plus"/>Add employee</button>
      </div></header>
      <div className="employee-grid">
        {employees.map(employee=><article className="employee-card" key={employee.id}>
          <div className="employee-photo">{employeePhotoUrl(employee.photo)?<img src={employeePhotoUrl(employee.photo)} alt={`${employee.firstName} ${employee.lastName}`}/>:<span>{employee.firstName.charAt(0)}{employee.lastName.charAt(0)}</span>}</div>
          <div className="employee-info"><p>Employee</p><h2>{employee.firstName} {employee.lastName}</h2></div>
          <div className="employee-actions"><RowActions label={`${employee.firstName} ${employee.lastName}`}
            onEdit={()=>setEditingEmployee(employee)}
            onDelete={()=>{if(window.confirm(`Delete ${employee.firstName} ${employee.lastName}?`))deleteEmployee(employee);}}
            canDelete={isAdmin}
          /></div>
        </article>)}
      </div>
      {!employees.length&&<div className="stations-empty">No employee records added</div>}
      </> : activePage==="Suppliers and Brand" ? <>
      <header><div><h1>Suppliers and Brand</h1></div><div className="header-actions"><button className="add-button" onClick={()=>setBrandModalOpen(true)}><Icon name="plus"/>Add brand</button><button className="add-button" onClick={()=>setSupplierModalOpen(true)}><Icon name="plus"/>Add supplier</button></div></header>
      <div className="table-card cpu-table">
        <div className="table-wrap"><table><thead><tr><th>Brand name</th><th></th></tr></thead>
          <tbody>{brands.map(brand=><tr key={brand.id}>
            <td><div className="item-name"><span className="product-icon"><Icon name="grid" size={16}/></span><strong>{brand.name}</strong></div></td>
            <td><RowActions label={brand.name}
              onEdit={()=>setEditingBrand(brand)}
              onDelete={()=>{if(!requireAdminAction("delete inventory"))return;if(window.confirm(`Delete ${brand.name}?`)){setBrands(current=>current.filter(record=>record.id!==brand.id));recordActivity("Deleted","Brand",brand.name);}}}
              canDelete={isAdmin}
            /></td>
          </tr>)}</tbody></table>
          {!brands.length&&<div className="empty">No brands added</div>}
        </div>
      </div>
      <div className="table-card cpu-table">
        <div className="table-wrap"><table><thead><tr><th>Supplier name</th><th>Contact person</th><th>Email</th><th>Phone</th><th>Address</th><th></th></tr></thead>
          <tbody>{suppliers.map(supplier=><tr key={supplier.id}>
            <td><div className="item-name"><span className="product-icon"><Icon name="users" size={16}/></span><strong>{supplier.name}</strong></div></td>
            <td>{supplier.contact}</td><td>{supplier.email}</td><td>{supplier.phone}</td><td>{supplier.address}</td>
            <td><RowActions label={supplier.name}
              onEdit={()=>setEditingSupplier(supplier)}
              onDelete={()=>{if(!requireAdminAction("delete inventory"))return;if(window.confirm(`Delete ${supplier.name}?`)){setSuppliers(current=>current.filter(record=>record.id!==supplier.id));recordActivity("Deleted","Supplier",supplier.name);}}}
              canDelete={isAdmin}
            /></td>
          </tr>)}</tbody></table>
          {!suppliers.length&&<div className="empty">No suppliers added</div>}
        </div>
      </div>
      </> : activePage==="User management"&&isAdmin ? <>
      <header className="employee-header"><div><h1>User management</h1><p className="activity-subtitle">Assign Admin and User access for existing accounts.</p></div></header>
      {userManagementError&&<div className="storage-alert" role="alert">{userManagementError}</div>}
      <div className="table-card user-management-card">
        {userManagementLoading?<div className="empty">Loading accounts…</div>:userProfiles.length?<div className="table-wrap">
          <table><thead><tr><th>Account</th><th>Created</th><th>Role</th><th></th></tr></thead>
            <tbody>{userProfiles.map(profile=>{
              const role=userRoleDrafts[profile.id]??profile.role;
              const isCurrentUser=profile.id===user.id;
              return <tr key={profile.id}>
                <td>{profile.email||"No email address"}</td>
                <td>{new Date(profile.created_at).toLocaleDateString()}</td>
                <td><select className="role-select" value={role} disabled={isCurrentUser||roleChangeBusyUserId!==null} onChange={event=>{
                  const nextRole=event.target.value;
                  if(nextRole==="admin"||nextRole==="user")setUserRoleDrafts(current=>({...current,[profile.id]:nextRole}));
                }} aria-label={`Role for ${profile.email||"account"}`}>
                  <option value="admin">Admin</option><option value="user">User</option>
                </select></td>
                <td>{isCurrentUser?<span className="current-account-label">Current account</span>:<button type="button" className="filter-button role-save-button" disabled={role===profile.role||roleChangeBusyUserId!==null} onClick={()=>void saveUserRole(profile,role)}>{roleChangeBusyUserId===profile.id?"Saving…":"Save role"}</button>}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>:<div className="empty">No user accounts found</div>}
      </div>
      <p className="user-management-note">New accounts are created through the sign-up screen and start as Users. At least one Admin account must remain.</p>
      </> : activePage==="Reports" ? <>
      <header className="activity-header">
        <div><h1>Reports</h1><p className="activity-subtitle">Recent inventory and account changes</p></div>
        <span className="activity-total">{activityLog.length} activities</span>
      </header>
      <div className="activity-feed" aria-label="Activity notifications">
        {activityLog.length?activityLog.map(activity=><article className="activity-notification" key={activity.id}>
          <span className={`activity-action ${activity.action.toLowerCase()}`}>{activity.action}</span>
          <div className="activity-message"><strong>{activity.entity}</strong><span>{activity.label}</span><span className="activity-actor">Changed by {activity.actor||"Account not recorded"}</span></div>
          <time dateTime={activity.timestamp}>{new Date(activity.timestamp).toLocaleString()}</time>
        </article>):<div className="activity-empty">No activity yet. Inventory changes and account-role updates will appear here.</div>}
      </div>
      </> : <>
      <header><div><h1>{activePage}</h1></div></header>
      <div className="stats">
        <article><div className="stat-icon purple"><Icon name="box"/></div><div><p>12 FLOOR STATIONS</p><strong>{stationsByFloor["12 Floor"].length}</strong><small>Stations on 12 Floor</small></div></article>
        <article><div className="stat-icon purple"><Icon name="box"/></div><div><p>15 FLOOR STATIONS</p><strong>{stationsByFloor["15 Floor"].length}</strong><small>Stations on 15 Floor</small></div></article>
        <article><div className="stat-icon blue"><Icon name="cpu"/></div><div><p>CPU</p><strong>{cpus.length}</strong><small>Registered CPUs</small></div></article>
        <article><div className="stat-icon amber"><Icon name="monitor"/></div><div><p>MONITOR</p><strong>{monitors.length}</strong><small>Registered monitors</small></div></article>
        <article><div className="stat-icon red"><Icon name="headset"/></div><div><p>HEADSET</p><strong>{headsets.length}</strong><small>Registered headsets</small></div></article>
        <article><div className="stat-icon red"><Icon name="camera"/></div><div><p>CAMERA</p><strong>{cameras.length}</strong><small>Registered cameras</small></div></article>
        <article><div className="stat-icon purple"><Icon name="mouse"/></div><div><p>MOUSE</p><strong>{mice.length}</strong><small>Registered mice</small></div></article>
        <article><div className="stat-icon amber"><Icon name="keyboard"/></div><div><p>KEYBOARD</p><strong>{keyboards.length}</strong><small>Registered keyboards</small></div></article>
      </div>
      <div className="table-card">
        <div className="table-toolbar">
          <div className="search"><Icon name="search" size={16}/><input value={inventoryStationSearch} onChange={event=>setInventoryStationSearch(event.target.value)} placeholder="Search stations..." /></div>
          <select value={inventoryFloorFilter} onChange={event=>setInventoryFloorFilter(event.target.value)}>
            <option>All Floors</option>
            <option>12 Floor</option>
            <option>15 Floor</option>
          </select>
        </div>
        <div className="inventory-station-grid">
          {visibleInventoryStations.map(({floor,name})=>{
            const key=`${floor}:${name}`;
            const assignedEmployee=employees.find(employee=>`${employee.firstName} ${employee.lastName}`===stationEmployeeAssignments[key]);
            const monitorsForStation=stationMonitorAssignments[key];
            const monitor=[monitorsForStation?.monitor1,monitorsForStation?.monitor2].filter(Boolean).join(", ");
            return <article className="employee-card inventory-station-card" key={key}>
              <div className="employee-photo inventory-station-photo">
                {assignedEmployee&&employeePhotoUrl(assignedEmployee.photo)?<img src={employeePhotoUrl(assignedEmployee.photo)} alt={`${assignedEmployee.firstName} ${assignedEmployee.lastName}`}/>:assignedEmployee?<span>{assignedEmployee.firstName.charAt(0)}{assignedEmployee.lastName.charAt(0)}</span>:<span>—</span>}
              </div>
              <div className="employee-info inventory-station-info"><p>{floor} · {name}</p><h2>{stationEmployeeAssignments[key]||"Unassigned"}</h2></div>
              <div className="inventory-station-details">
                <div>{stationCpuAssignments[key]||"—"}</div>
                <div>{monitor||"—"}</div>
              </div>
            </article>;
          })}
          {!visibleInventoryStations.length&&<div className="empty">{stationsByFloor["12 Floor"].length||stationsByFloor["15 Floor"].length?"No stations match your search":"No stations created"}</div>}
        </div>
      </div>
      </>}
    </section>
    {modalOpen&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setModalOpen(false)}><form className="modal" onSubmit={addItem}>
      <div className="modal-heading"><div><p className="eyebrow">Inventory</p><h2>Add new item</h2></div><button type="button" onClick={()=>setModalOpen(false)}>×</button></div>
      <label>Item name<input name="name" required placeholder="e.g. Wireless Mouse"/></label><div className="form-grid"><label>CPU<input name="sku" required placeholder="WM-001"/></label><label>Station number<select name="category"><option>Station 1</option><option>Station 2</option><option>Station 3</option><option>Station 4</option></select></label></div><div className="form-grid"><label>Stations<input name="stations" required placeholder="e.g. 1"/></label><label>Quantity<input name="quantity" type="number" min="0" required defaultValue="0"/></label></div><div className="form-grid"><label>Unit price<input name="price" type="number" min="0" step="0.01" required defaultValue="0"/></label></div><div className="modal-actions"><button type="button" onClick={()=>setModalOpen(false)}>Cancel</button><button type="submit" className="add-button">Add item</button></div>
    </form></div>}
    {peripheralModal&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setPeripheralModal(null)}><form className="modal cpu-modal" onSubmit={addPeripheral}>
      <div className="modal-heading"><div><p className="eyebrow">Asset registration</p><h2>Add {peripheralModal.toLowerCase()}</h2></div><button type="button" onClick={()=>setPeripheralModal(null)}>×</button></div>
      <div className="cpu-modal-grid">
        <label>{peripheralModal} number<input name="assetNumber" required placeholder={`e.g. ${peripheralModal.toUpperCase()}-001`}/></label>
        <label>{peripheralModal} brand<select name="brand" required><option value="" disabled>Select brand</option>{brands.length?brands.map(brand=><option key={brand.id} value={brand.name}>{brand.name}</option>):<option value="" disabled>No brands added</option>}</select></label>
        <label>Price<input name="price" type="number" min="0" step="0.01" required placeholder="0.00"/></label>
        <label>Date of purchase<input name="purchaseDate" type="date" required/></label>
        <label>Supplier<select name="supplier" required><option value="" disabled>Select supplier</option>{suppliers.map(supplier=><option key={supplier.id} value={supplier.name}>{supplier.name}</option>)}</select></label>
      </div>
      <div className="modal-actions"><button type="button" onClick={()=>setPeripheralModal(null)}>Cancel</button><button type="submit" className="add-button"><Icon name="plus"/>Add {peripheralModal.toLowerCase()}</button></div>
    </form></div>}
    {editingPeripheral&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setEditingPeripheral(null)}><form className="modal cpu-modal" onSubmit={savePeripheralEdit}>
      <div className="modal-heading"><div><p className="eyebrow">{editingPeripheral.kind} record</p><h2>Edit {editingPeripheral.kind.toLowerCase()}</h2></div><button type="button" onClick={()=>setEditingPeripheral(null)}>×</button></div>
      <div className="cpu-modal-grid">
        <label>{editingPeripheral.kind} number<input name="assetNumber" required defaultValue={editingPeripheral.record.number}/></label>
        <label>{editingPeripheral.kind} brand<select name="brand" required defaultValue={editingPeripheral.record.brand}>{brands.map(brand=><option key={brand.id} value={brand.name}>{brand.name}</option>)}</select></label>
        <label>Price<input name="price" type="number" min="0" step="0.01" required defaultValue={editingPeripheral.record.price}/></label>
        <label>Date of purchase<input name="purchaseDate" type="date" required defaultValue={editingPeripheral.record.purchaseDate}/></label>
        <label>Supplier<select name="supplier" required defaultValue={editingPeripheral.record.supplier}>{suppliers.map(supplier=><option key={supplier.id} value={supplier.name}>{supplier.name}</option>)}</select></label>
      </div>
      <div className="modal-actions"><button type="button" onClick={()=>setEditingPeripheral(null)}>Cancel</button><button type="submit" className="add-button">Save changes</button></div>
    </form></div>}
    {cpuModalOpen&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setCpuModalOpen(false)}><form className="modal cpu-modal" onSubmit={addCpu}>
      <div className="modal-heading"><div><p className="eyebrow">Asset registration</p><h2>Add CPU</h2></div><button type="button" onClick={()=>setCpuModalOpen(false)}>×</button></div>
      <div className="cpu-modal-grid">
        <label>CPU number<input name="cpuNumber" required placeholder="e.g. CPU-001"/></label>
        <label>CPU brand<select name="brand" required>
          <option value="" disabled>Select brand</option>
          {brands.length?brands.map(brand=><option key={brand.id} value={brand.name}>{brand.name}</option>):<option value="" disabled>No brands added</option>}
        </select></label>
        <label>Price<input name="price" type="number" min="0" step="0.01" required placeholder="0.00"/></label>
        <label>Date of purchase<input name="purchaseDate" type="date" required/></label>
        <label>Supplier<select name="supplier" required>
          <option value="" disabled>Select supplier</option>
          {suppliers.map(supplier=><option key={supplier.id} value={supplier.name}>{supplier.name}</option>)}
        </select></label>
      </div>
      <div className="modal-actions"><button type="button" onClick={()=>setCpuModalOpen(false)}>Cancel</button><button type="submit" className="add-button"><Icon name="plus"/>Add CPU</button></div>
    </form></div>}
    {supplierModalOpen&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setSupplierModalOpen(false)}><form className="modal cpu-modal" onSubmit={addSupplier}>
      <div className="modal-heading"><div><p className="eyebrow">Supplier registration</p><h2>Add supplier</h2></div><button type="button" onClick={()=>setSupplierModalOpen(false)}>×</button></div>
      <div className="cpu-modal-grid">
        <label>Supplier name<input name="supplierName" required placeholder="e.g. ABC Technology"/></label>
        <label>Contact person<input name="contact" required placeholder="Full name"/></label>
        <label>Email<input name="email" type="email" required placeholder="supplier@example.com"/></label>
        <label>Phone<input name="phone" required placeholder="Phone number"/></label>
        <label>Address<input name="address" required placeholder="Supplier address"/></label>
      </div>
      <div className="modal-actions"><button type="button" onClick={()=>setSupplierModalOpen(false)}>Cancel</button><button type="submit" className="add-button"><Icon name="plus"/>Add supplier</button></div>
    </form></div>}
    {monitorModalOpen&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setMonitorModalOpen(false)}><form className="modal cpu-modal" onSubmit={addMonitor}>
      <div className="modal-heading"><div><p className="eyebrow">Asset registration</p><h2>Add monitor</h2></div><button type="button" onClick={()=>setMonitorModalOpen(false)}>×</button></div>
      <div className="cpu-modal-grid">
        <label>Monitor number<input name="monitorNumber" required placeholder="e.g. MON-001"/></label>
        <label>Monitor brand<select name="brand" required>
          <option value="" disabled>Select brand</option>
          {brands.length?brands.map(brand=><option key={brand.id} value={brand.name}>{brand.name}</option>):<option value="" disabled>No brands added</option>}
        </select></label>
        <label>Screen size<input name="size" required placeholder="e.g. 24 inch"/></label>
        <label>Price<input name="price" type="number" min="0" step="0.01" required placeholder="0.00"/></label>
        <label>Date of purchase<input name="purchaseDate" type="date" required/></label>
        <label>Supplier<select name="supplier" required>
          <option value="" disabled>Select supplier</option>
          {suppliers.map(supplier=><option key={supplier.id} value={supplier.name}>{supplier.name}</option>)}
        </select></label>
      </div>
      <div className="modal-actions"><button type="button" onClick={()=>setMonitorModalOpen(false)}>Cancel</button><button type="submit" className="add-button"><Icon name="plus"/>Add monitor</button></div>
    </form></div>}
    {brandModalOpen&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setBrandModalOpen(false)}><form className="modal" onSubmit={addBrand}>
      <div className="modal-heading"><div><p className="eyebrow">Brand registration</p><h2>Add brand</h2></div><button type="button" onClick={()=>setBrandModalOpen(false)}>×</button></div>
      <label>Brand name<input name="brandName" required placeholder="e.g. Dell"/></label>
      <div className="modal-actions"><button type="button" onClick={()=>setBrandModalOpen(false)}>Cancel</button><button type="submit" className="add-button"><Icon name="plus"/>Add brand</button></div>
    </form></div>}
    {employeeModalOpen&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setEmployeeModalOpen(false)}><form className="modal" onSubmit={addEmployee}>
      <div className="modal-heading"><div><p className="eyebrow">Employee registration</p><h2>Add employee</h2></div><button type="button" onClick={()=>setEmployeeModalOpen(false)}>×</button></div>
      <div className="form-grid"><label>First name<input name="firstName" required placeholder="e.g. Juan"/></label><label>Last name<input name="lastName" required placeholder="e.g. Dela Cruz"/></label></div>
      <label>Picture<input name="photo" type="file" accept="image/*"/></label>
      <div className="modal-actions"><button type="button" onClick={()=>setEmployeeModalOpen(false)} disabled={employeePhotoBusy}>Cancel</button><button type="submit" className="add-button" disabled={employeePhotoBusy}><Icon name="plus"/>{employeePhotoBusy?"Uploading photo…":"Add employee"}</button></div>
    </form></div>}
    {editingEmployee&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setEditingEmployee(null)}><form className="modal" onSubmit={saveEmployeeEdit}>
      <div className="modal-heading"><div><p className="eyebrow">Employee record</p><h2>Edit employee</h2></div><button type="button" onClick={()=>setEditingEmployee(null)}>×</button></div>
      <div className="form-grid"><label>First name<input name="firstName" required defaultValue={editingEmployee.firstName}/></label><label>Last name<input name="lastName" required defaultValue={editingEmployee.lastName}/></label></div>
      <label>Picture<input name="photo" type="file" accept="image/*"/></label>
      <div className="modal-actions"><button type="button" onClick={()=>setEditingEmployee(null)} disabled={employeePhotoBusy}>Cancel</button><button type="submit" className="add-button" disabled={employeePhotoBusy}>{employeePhotoBusy?"Uploading photo…":"Save changes"}</button></div>
    </form></div>}
    {stationEditChoice&&<div className="modal-backdrop" onMouseDown={event=>event.target===event.currentTarget&&setStationEditChoice(null)}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="station-edit-choice-title">
      <div className="modal-heading"><div><p className="eyebrow">{stationEditChoice.floor} · {stationEditChoice.name}</p><h2 id="station-edit-choice-title">What would you like to edit?</h2></div><button type="button" onClick={()=>setStationEditChoice(null)} aria-label="Close">×</button></div>
      <div className="modal-actions"><button type="button" onClick={editStationNumber}>Edit station number</button><button type="button" className="add-button" onClick={editStationDetails}>Edit station details</button></div>
    </section></div>}
    {editingStation&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setEditingStation(null)}><form className="modal" onSubmit={event=>{event.preventDefault();const form=new FormData(event.currentTarget);saveStationName(String(form.get("stationName")));}}><div className="modal-heading"><div><p className="eyebrow">{selectedFloor}</p><h2>Edit station number</h2></div><button type="button" onClick={()=>setEditingStation(null)}>×</button></div><label>Station number<input name="stationName" required defaultValue={editingStation}/></label><div className="modal-actions"><button type="button" onClick={()=>setEditingStation(null)}>Cancel</button><button type="submit" className="add-button">Save changes</button></div></form></div>}
    {editingCpu&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setEditingCpu(null)}><form className="modal cpu-modal" onSubmit={saveCpuEdit}><div className="modal-heading"><div><p className="eyebrow">CPU record</p><h2>Edit CPU</h2></div><button type="button" onClick={()=>setEditingCpu(null)}>×</button></div><div className="cpu-modal-grid"><label>CPU number<input name="cpuNumber" required defaultValue={editingCpu.number}/></label><label>CPU brand<select name="brand" required defaultValue={editingCpu.brand}>{brands.map(brand=><option key={brand.id} value={brand.name}>{brand.name}</option>)}</select></label><label>Price<input name="price" type="number" min="0" step="0.01" required defaultValue={editingCpu.price}/></label><label>Date of purchase<input name="purchaseDate" type="date" required defaultValue={editingCpu.purchaseDate}/></label><label>Supplier<select name="supplier" required defaultValue={editingCpu.supplier}>{suppliers.map(supplier=><option key={supplier.id} value={supplier.name}>{supplier.name}</option>)}</select></label></div><div className="modal-actions"><button type="button" onClick={()=>setEditingCpu(null)}>Cancel</button><button type="submit" className="add-button">Save changes</button></div></form></div>}
    {editingMonitor&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setEditingMonitor(null)}>
      <form className="modal cpu-modal" onSubmit={saveMonitorEdit}>
        <div className="modal-heading"><div><p className="eyebrow">Monitor record</p><h2>Edit monitor</h2></div><button type="button" onClick={()=>setEditingMonitor(null)}>×</button></div>
        <div className="cpu-modal-grid">
          <label>Monitor number<input name="monitorNumber" required defaultValue={editingMonitor.number}/></label>
          <label>Monitor brand<select name="brand" required defaultValue={editingMonitor.brand}>{brands.map(brand=><option key={brand.id} value={brand.name}>{brand.name}</option>)}</select></label>
          <label>Screen size<input name="size" required defaultValue={editingMonitor.size}/></label>
          <label>Price<input name="price" type="number" min="0" step="0.01" required defaultValue={editingMonitor.price}/></label>
          <label>Date of purchase<input name="purchaseDate" type="date" required defaultValue={editingMonitor.purchaseDate}/></label>
          <label>Supplier<select name="supplier" required defaultValue={editingMonitor.supplier}>{suppliers.map(supplier=><option key={supplier.id} value={supplier.name}>{supplier.name}</option>)}</select></label>
        </div>
        <div className="modal-actions"><button type="button" onClick={()=>setEditingMonitor(null)}>Cancel</button><button type="submit" className="add-button">Save changes</button></div>
      </form>
    </div>}
    {editingSupplier&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setEditingSupplier(null)}><form className="modal cpu-modal" onSubmit={saveSupplierEdit}><div className="modal-heading"><div><p className="eyebrow">Supplier record</p><h2>Edit supplier</h2></div><button type="button" onClick={()=>setEditingSupplier(null)}>×</button></div><div className="cpu-modal-grid"><label>Supplier name<input name="supplierName" required defaultValue={editingSupplier.name}/></label><label>Contact person<input name="contact" required defaultValue={editingSupplier.contact}/></label><label>Email<input name="email" type="email" required defaultValue={editingSupplier.email}/></label><label>Phone<input name="phone" required defaultValue={editingSupplier.phone}/></label><label>Address<input name="address" required defaultValue={editingSupplier.address}/></label></div><div className="modal-actions"><button type="button" onClick={()=>setEditingSupplier(null)}>Cancel</button><button type="submit" className="add-button">Save changes</button></div></form></div>}
    {editingBrand&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setEditingBrand(null)}><form className="modal" onSubmit={saveBrandEdit}><div className="modal-heading"><div><p className="eyebrow">Brand record</p><h2>Edit brand</h2></div><button type="button" onClick={()=>setEditingBrand(null)}>×</button></div><label>Brand name<input name="brandName" required defaultValue={editingBrand.name}/></label><div className="modal-actions"><button type="button" onClick={()=>setEditingBrand(null)}>Cancel</button><button type="submit" className="add-button">Save changes</button></div></form></div>}
    {editingItem&&<div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&setEditingItem(null)}><form className="modal" onSubmit={saveItemEdit}><div className="modal-heading"><div><p className="eyebrow">Inventory record</p><h2>Edit item</h2></div><button type="button" onClick={()=>setEditingItem(null)}>×</button></div><label>Item name<input name="name" required defaultValue={editingItem.name}/></label><div className="form-grid"><label>CPU<input name="sku" required defaultValue={editingItem.sku}/></label><label>Quantity<input name="quantity" type="number" min="0" required defaultValue={editingItem.quantity}/></label></div><label>Unit price<input name="price" type="number" min="0" step="0.01" required defaultValue={editingItem.price}/></label><div className="modal-actions"><button type="button" onClick={()=>setEditingItem(null)}>Cancel</button><button type="submit" className="add-button">Save changes</button></div></form></div>}
    {qrStation&&<div className="modal-backdrop" onMouseDown={event=>event.target===event.currentTarget&&setQrStation(null)}>
      <div className="modal station-qr-modal" role="dialog" aria-modal="true" aria-labelledby="station-qr-title">
        <div className="modal-heading"><div><p className="eyebrow">{qrStation.floor}</p><h2 id="station-qr-title">{qrStation.name} QR code</h2></div><button type="button" onClick={()=>setQrStation(null)} aria-label="Close station QR code">×</button></div>
        <div className="station-qr-image"><QRCodeSVG value={getStationQrPayload(qrStation.floor,qrStation.name)} size={256} level="M" includeMargin title={`QR code for ${qrStation.floor} ${qrStation.name}`}/></div>
        <p className="station-qr-description">Scan for the station, employee, assigned equipment details, and equipment counts.</p>
        <div className="modal-actions"><button type="button" className="add-button" onClick={()=>setQrStation(null)}>Done</button></div>
      </div>
    </div>}
    {signOutConfirmation}
  </main>;
}
